/** `/admin/purge-repo` (issue #377) through the Worker's entry, over a real D1 and IssueStore. */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "./index.js";
import { upsertFtsRow } from "./fts.js";
import { upsertEdges } from "./graph.js";

const TOKEN = "synthetic-admin-token";
const AT = "2026-01-01T00:00:00Z";
const TABLES = [
  "/issues", "/releases", "/docs", "/wiki-docs", "/recent-diffs",
  "/recent-comments", "/recent-reviews", "/recent-review-comments",
];
const MARKS = [
  "", "releases:", "docs:", "comments:", "reviews:", "review_comments:", "diffs:", "diffs_backfill:", "wiki:", "wiki-lap:",
];

let deleted: string[][];
/** Delete calls Vectorize accepts before it starts failing. */
let vectorCallsLeft: number;

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => {
  deleted = [];
  vectorCallsLeft = Infinity;
});

const store = () => env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));

async function purge(query: string, polled = "synthetic/polled"): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://rag.example.com/admin/purge-repo?${query}`, { method: "POST", headers: { ADMIN_TOKEN: TOKEN } }),
    {
      ...env, DB_FTS: env.DB_FTS, ISSUE_STORE: env.ISSUE_STORE, ADMIN_TOKEN: TOKEN, POLL_REPOS: polled,
      VECTORIZE: {
        deleteByIds: async (ids: string[]) => {
          // The limit production answers with (issue #428).
          if (ids.length > 100) throw new Error(`too many ids in payload; max id count is 100, got ${ids.length}`);
          if (vectorCallsLeft-- <= 0) throw new Error("vectorize down");
          deleted.push(ids);
        },
      },
    } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

/** Three rows, an edge each way with `synthetic/linked`, one record per table, every watermark. */
async function seed(repo: string): Promise<void> {
  for (const n of [1, 2, 3]) {
    await upsertFtsRow(env.DB_FTS, {
      vectorId: `${repo}#${n}`, repo, type: "issue", number: n, state: "open", labels: "", milestone: "",
      assignees: "", updatedAt: AT, content: `purgeable${repo.replace(/\W/g, "")}`,
    });
  }
  const edge = (id: string) => [{ dstVectorId: id, dstSlug: id, edgeKind: "similar" }];
  await upsertEdges(env.DB_FTS, `${repo}#1`, repo, `${repo}#1`, edge("synthetic/linked#9"));
  await upsertEdges(env.DB_FTS, `linked-to-${repo}`, "synthetic/linked", "synthetic/linked#9", edge(`${repo}#2`));
  const common = { repo, number: 1, createdAt: AT, updatedAt: AT, author: "octo", bodyHash: "h" };
  const records: Array<[string, unknown]> = [
    ["/upsert", { ...common, type: "issue", state: "open", title: "t", labels: [], milestone: "", assignees: [] }],
    ["/upsert-release", { ...common, tagName: "v1", name: "v1", body: "", prerelease: false, publishedAt: AT }],
    ["/upsert-doc", { repo, path: "a.md", blobSha: "b", updatedAt: AT }],
    ["/upsert-wiki-doc", { repo, pageName: "Home", extension: "md", contentHash: "h", updatedAt: AT }],
    ["/upsert-diff", {
      repo, commitSha: "c", filePath: "a", fileStatus: "added", commitDate: AT, commitAuthor: "octo",
      blobShaBefore: null, blobShaAfter: "b", indexedAt: AT,
    }],
    ["/upsert-comment", { ...common, commentId: 1 }],
    ["/upsert-review", { ...common, reviewId: 1, state: "APPROVED", submittedAt: AT }],
    ["/upsert-review-comment", { ...common, commentId: 1, filePath: "a", line: 1, commitId: "c" }],
    ...MARKS.map((prefix): [string, unknown] => ["/watermark", { repo: `${prefix}${repo}`, lastPolledAt: AT, etag: "e" }]),
  ];
  for (const [path, body] of records) {
    const response = await store().fetch(new Request(`http://store${path}`, { method: "POST", body: JSON.stringify(body) }));
    expect(response.status).toBe(200);
  }
}

async function state(repo: string) {
  const n = async (sql: string, value: string) => (await env.DB_FTS.prepare(sql).bind(value).first<{ n: number }>())?.n;
  const get = (path: string, key: string) => store().fetch(new Request(`http://store${path}?repo=${encodeURIComponent(key)}&since=2000-01-01T00:00:00Z`));
  return {
    rows: await n("SELECT COUNT(*) AS n FROM search_docs WHERE repo = ?", repo),
    words: await n("SELECT COUNT(*) AS n FROM search_docs_nat_fts_v3 WHERE search_docs_nat_fts_v3 MATCH ?", `purgeable${repo.replace(/\W/g, "")}`),
    edges: await n("SELECT COUNT(*) AS n FROM doc_edges WHERE repo = ?1 OR dst_vector_id LIKE ?1 || '#%'", repo),
    records: await Promise.all(TABLES.map(async (path) => ((await (await get(path, repo)).json()) as unknown[]).length)),
    marks: (await Promise.all(MARKS.map((prefix) => get("/watermark", `${prefix}${repo}`)))).filter((r) => r.ok).length,
  };
}

const SEEDED = { rows: 3, words: 3, edges: 2, records: TABLES.map(() => 1), marks: MARKS.length };
const EMPTY = { rows: 0, words: 0, edges: 0, records: TABLES.map(() => 0), marks: 0 };

describe("/admin/purge-repo", () => {
  it("removes one name from all four stores over bounded calls, and no other's", async () => {
    // Neighbours on both sides in row order: the batch is cut by row number.
    const [before, old, after] = ["synthetic/old", "synthetic/old-name", "synthetic/old-name-2"];
    for (const repo of [before, old, after]) await seed(repo);
    expect(await state(old)).toEqual(SEEDED);

    const first = await (await purge(`repo=${old}&limit=2`)).json();
    expect(first).toEqual({ repo: old, dryRun: false, rows: 2, edges: 1, records: 0, remaining: 1, done: false });
    expect((await state(old)).records).toEqual(SEEDED.records);

    const second = await (await purge(`repo=${old}&limit=2`)).json();
    expect(second).toEqual({ repo: old, dryRun: false, rows: 1, edges: 1, records: TABLES.length + MARKS.length, remaining: 0, done: true });
    expect(deleted).toEqual([[`${old}#1`, `${old}#2`], [`${old}#3`]]);
    expect(await state(old)).toEqual(EMPTY);
    expect(await state(before)).toEqual(SEEDED);
    expect(await state(after)).toEqual(SEEDED);

    expect(await (await purge(`repo=${old}`)).json()).toMatchObject({ rows: 0, edges: 0, records: 0, done: true });
  });

  it("only counts on a dry run", async () => {
    const repo = "synthetic/dry";
    await seed(repo);
    expect(await (await purge(`repo=${repo}&dry_run=true`)).json()).toEqual({
      repo, dryRun: true, rows: 3, edges: 2, records: TABLES.length + MARKS.length, remaining: 3, done: false,
    });
    expect(deleted).toEqual([]);
    expect(await state(repo)).toEqual(SEEDED);
  });

  it("keeps the rows, the only list of the vector IDs, when the vectors cannot be deleted", async () => {
    const repo = "synthetic/vector-failure";
    await seed(repo);
    vectorCallsLeft = 0;
    expect((await purge(`repo=${repo}`)).status).toBe(500);
    expect(await state(repo)).toEqual(SEEDED);
  });

  it("splits the vector delete, and removes no row until every part succeeded", async () => {
    const repo = "synthetic/many";
    await seed(repo);
    for (let n = 4; n <= 250; n++) {
      await upsertFtsRow(env.DB_FTS, {
        vectorId: `${repo}#${n}`, repo, type: "issue", number: n, state: "open", labels: "", milestone: "",
        assignees: "", updatedAt: AT, content: "filler",
      });
    }
    const seeded = await state(repo);
    expect(seeded).toEqual({ ...SEEDED, rows: 250 });

    vectorCallsLeft = 1;
    expect((await purge(`repo=${repo}`)).status).toBe(500);
    expect(deleted.map((ids) => ids.length)).toEqual([100]);
    expect(await state(repo)).toEqual(seeded);

    deleted = [];
    vectorCallsLeft = Infinity;
    expect(await (await purge(`repo=${repo}`)).json()).toMatchObject({ rows: 250, edges: 2, remaining: 0, done: true });
    expect(deleted.map((ids) => ids.length)).toEqual([100, 100, 50]);
    expect(new Set(deleted.flat()).size).toBe(250);
    expect(await state(repo)).toEqual(EMPTY);
  });

  it.each([
    ["a polled repository", "repo=synthetic/kept", 409],
    ["a polled repository in another case", "repo=Synthetic/Kept", 409],
    ["limit=0", "repo=synthetic/x&limit=0", 400],
    ["limit=501", "repo=synthetic/x&limit=501", 400],
    ["an unclear dry_run", "repo=synthetic/x&dry_run=yes", 400],
  ])("refuses %s and removes nothing", async (_label, query, status) => {
    if (status === 409) await seed("synthetic/kept");
    expect((await purge(query, "synthetic/a, synthetic/kept")).status).toBe(status);
    expect(deleted).toEqual([]);
    if (status === 409) expect(await state("synthetic/kept")).toEqual(SEEDED);
  });
});
