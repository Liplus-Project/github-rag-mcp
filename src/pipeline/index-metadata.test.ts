import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types.js";
import { ingestIssueComment, ingestPRReview, ingestPRReviewComment } from "./embed-comment.js";
import { processAndUpsertCommitDiff } from "./embed-diff.js";
import { processAndUpsertDoc, processAndUpsertWikiDoc } from "./embed-doc.js";
import { processAndUpsertIssue, type GitHubIssueData } from "./embed-issue.js";
import { processAndUpsertRelease } from "./embed-release.js";
import installation from "../../docs/guides/installation.md?raw";
import installationJa from "../../docs/guides/installation.ja.md?raw";

const REPO = "acme/widgets";
const CREATED = "2026-01-01T00:00:00Z";
const UPDATED = "2026-01-02T00:00:00Z";
const user = { login: "octo" };

let vectors: Array<{ id: string; values: number[]; metadata: Record<string, unknown> }>;
let ftsAttempts: number;
let ftsFails: boolean;
let stored: Record<string, unknown>[];

const store = {
  fetch: async (request: Request) => {
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    stored.push((await request.json()) as Record<string, unknown>);
    return new Response("ok");
  },
} as unknown as DurableObjectStub;

function mkEnv(): Env {
  const write = async () => {
    ftsAttempts++;
    if (ftsFails) throw new Error("d1 down");
    return { results: [], meta: {} };
  };
  const statement = { bind: () => statement, run: write, all: async () => ({ results: [] }), first: async () => null };
  return {
    AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => [0.1, 0.2]) }) },
    VECTORIZE: { upsert: async (batch: typeof vectors) => { vectors.push(...batch); } },
    DB_FTS: { prepare: () => statement, batch: async (statements: unknown[]) => { await write(); return statements.map(() => ({ results: [] })); } },
  } as unknown as Env;
}

function mkIssue(overrides: Partial<GitHubIssueData> = {}): GitHubIssueData {
  return {
    number: 42, title: "a title", body: "a body", state: "open", labels: [], milestone: null, assignees: [],
    created_at: CREATED, updated_at: UPDATED, html_url: `https://github.com/${REPO}/issues/42`, ...overrides,
  };
}

const COMMENT = { id: 7, body: "A comment long enough to be indexed.", user, created_at: CREATED, updated_at: UPDATED };
const RELEASE = { tag_name: "v1.2.3", name: "v1.2.3", body: "Notes", prerelease: false, created_at: CREATED, published_at: UPDATED };

beforeEach(() => {
  vectors = [];
  stored = [];
  ftsAttempts = 0;
  ftsFails = false;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** What every vector carries, whatever its surface. */
const common = { repo: REPO, labels: "", milestone: "", assignees: "" };

describe("dense metadata", () => {
  it("carries an issue's state, sorted labels in four slots and a CSV, milestone and assignees", async () => {
    await processAndUpsertIssue(mkEnv(), store, REPO, mkIssue({
      labels: ["e", "c", "a", "d", "b"].map((name) => ({ name })),
      milestone: { title: "v2" },
      assignees: ["first", "second", "third"].map((login) => ({ login })),
    }));
    expect(vectors.map((v) => v.metadata)).toEqual([{
      repo: REPO, number: 42, type: "issue", state: "open", updated_at: UPDATED, milestone: "v2",
      labels: "a,b,c,d,e", label_0: "a", label_1: "b", label_2: "c", label_3: "d",
      assignees: "first,second,third", assignee_0: "first", assignee_1: "second",
    }]);
  });

  it("marks a pull request, and leaves unused slots empty", async () => {
    await processAndUpsertIssue(mkEnv(), store, REPO, mkIssue({
      state: "closed", labels: [{ name: "bug" }], pull_request: { url: "synthetic" },
    }));
    expect(vectors[0].metadata).toEqual({
      ...common, number: 42, type: "pull_request", state: "closed", updated_at: UPDATED,
      labels: "bug", label_0: "bug", label_1: "", label_2: "", label_3: "", assignee_0: "", assignee_1: "",
    });
  });

  it("writes the same fields when only the metadata changed", async () => {
    const changed = mkIssue({
      state: "closed", labels: ["d", "b", "c", "a"].map((name) => ({ name })),
      milestone: { title: "v2" }, assignees: [{ login: "first" }, { login: "second" }],
    });
    await processAndUpsertIssue(mkEnv(), store, REPO, changed);
    const [embedded] = vectors;
    // The record that write left, as it was before the metadata moved.
    const record = { ...stored[0], state: "open", labels: [], milestone: "", assignees: [] };
    const known = { fetch: async (r: Request) => (r.method === "GET" ? Response.json(record) : new Response("ok")) };
    const env = mkEnv();
    Object.assign(env.VECTORIZE, { getByIds: async () => [{ id: embedded.id, values: embedded.values, metadata: {} }] });
    vectors = [];

    const result = await processAndUpsertIssue(env, known as unknown as DurableObjectStub, REPO, changed);

    expect(result).toMatchObject({ embedded: false, metadataUpdated: true });
    expect(vectors).toEqual([embedded]);
  });

  it("carries a release's tag", async () => {
    await processAndUpsertRelease(mkEnv(), store, REPO, RELEASE as never);
    expect(vectors[0].metadata).toEqual({
      ...common, number: 0, type: "release", state: "published", updated_at: UPDATED, tag_name: "v1.2.3",
    });
  });

  it("carries a document's path, and a wiki page's", async () => {
    await processAndUpsertDoc(mkEnv(), store, REPO, "docs/a.md", "body", "blob");
    await processAndUpsertWikiDoc(mkEnv(), store, REPO, "Some-Page", "md", "body");
    const indexedAt = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(vectors.map((v) => v.metadata)).toEqual([
      { ...common, number: 0, type: "doc", state: "active", updated_at: indexedAt, doc_path: "docs/a.md" },
      {
        ...common, number: 0, type: "wiki_doc", state: "active", updated_at: indexedAt,
        wiki_path: "Some-Page", wiki_extension: "md",
      },
    ]);
  });

  it("carries a diff's commit, file, status, date, author and blob", async () => {
    await processAndUpsertCommitDiff(mkEnv(), store, REPO, {
      sha: "c1",
      commit: { message: "m", author: { name: "Octo Cat", date: CREATED }, committer: { date: UPDATED } },
      author: user,
      files: [{ filename: "src/a.ts", status: "modified", patch: "+a", sha: "b1" }],
    });
    expect(vectors).toHaveLength(1);
    const { metadata } = vectors[0];
    expect(metadata).toMatchObject({
      ...common, number: 0, type: "diff", state: "active",
      commit_sha: "c1", file_path: "src/a.ts", file_status: "modified", commit_author: "octo", blob_sha_after: "b1",
    });
    expect([CREATED, UPDATED]).toContain(metadata.commit_date);
    expect(metadata.updated_at).toBe(metadata.commit_date);
  });
});

describe("the metadata indexes the setup creates", () => {
  it.each([["English", installation], ["Japanese", installationJa]])("are complete in the %s guide", (_language, guide) => {
    const created = [...guide.matchAll(/create-metadata-index \S+ --type string --property-name (\w+)/g)].map((m) => m[1]);
    expect([...new Set(created)].sort()).toEqual([
      "assignee_0", "doc_path", "label_0", "label_1", "label_2", "label_3", "milestone", "repo", "state", "type",
    ]);
  });
});

describe("a failed FTS5 write outside documents", () => {
  const review = { id: 8, body: "A review long enough to be indexed.", user, state: "APPROVED", submitted_at: UPDATED };
  const inline = { ...COMMENT, id: 9, path: "src/a.ts", line: 3, commit_id: "c1" };

  it.each<[string, () => Promise<{ embedded: boolean; failed: boolean }>]>([
    ["issue", () => processAndUpsertIssue(mkEnv(), store, REPO, mkIssue())],
    ["pull request", () => processAndUpsertIssue(mkEnv(), store, REPO, mkIssue({ pull_request: { url: "synthetic" } }))],
    ["release", () => processAndUpsertRelease(mkEnv(), store, REPO, RELEASE as never)],
    ["comment", () => ingestIssueComment(mkEnv(), store, REPO, 42, COMMENT as never)],
    ["review", () => ingestPRReview(mkEnv(), store, REPO, 42, review as never)],
    ["review comment", () => ingestPRReviewComment(mkEnv(), store, REPO, 42, inline as never)],
  ])("keeps the %s's vector and records it as embedded", async (_name, ingest) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    ftsFails = true;

    const result = await ingest();

    expect(ftsAttempts).toBeGreaterThan(0);
    expect(result).toMatchObject({ embedded: true, failed: false });
    expect(vectors).toHaveLength(1);
    expect(stored).toHaveLength(1);
    expect(stored[0].bodyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(errors.mock.calls)).toContain("d1 down");
  });
});
