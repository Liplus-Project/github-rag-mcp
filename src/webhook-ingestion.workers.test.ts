/**
 * Webhook ingestion requirements (docs/requirements/webhook-ingestion.md), observed at the
 * Worker's front door: every delivery is a signed `POST /webhooks/github`. D1 and the
 * IssueStore Durable Object are real; Workers AI and Vectorize have no local emulation and
 * GitHub is off-limits, so those three are in-memory stand-ins.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "./index.js";
import { gitBlobSha } from "./doc-sparse.js";
import { queryFts, type FtsFilter } from "./fts.js";
import { pollDocs } from "./poller.js";
import { computeBodyHash } from "./pipeline/hash.js";
import {
  docVectorId,
  issueCommentVectorId,
  prReviewCommentVectorId,
  prReviewVectorId,
  releaseVectorId,
  vectorId,
} from "./pipeline/vector-id.js";

const SECRET = "synthetic-webhook-secret";
const T0 = "2026-01-01T00:00:00Z";
const T1 = "2026-01-02T00:00:00Z";
/** What api.github.com/meta answers here: documentation ranges, absent from the built-in fallback list. */
const HOOK_CIDRS = ["192.0.2.0/25", "2001:db8:a:8000::/49"];
const GITHUB_IP = "192.0.2.10";

type Json = Record<string, unknown>;
type Vector = { id: string; values: number[]; metadata: Record<string, string | number> };

let repo: string;
let vectors: Map<string, Vector>;
/** Texts handed to Workers AI, in order. */
let embedded: string[];
/** Every write reaching an index or the structured store. */
let writes: string[];
/** URLs requested from GitHub, the IP range lookup aside. */
let githubReads: string[];
let files: Record<string, string>;
let commitDetails: Record<string, Json>;

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));

beforeEach(() => {
  repo = `synthetic/${crypto.randomUUID()}`;
  vectors = new Map();
  embedded = [];
  writes = [];
  githubReads = [];
  files = {};
  commitDetails = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.github.com/meta") return Response.json({ hooks: HOOK_CIDRS });
    githubReads.push(url);
    const base = `https://api.github.com/repos/${repo}/`;
    if (url.startsWith(`${base}commits/`)) {
      const sha = url.slice(`${base}commits/`.length);
      return Response.json(commitDetails[sha] ?? { sha, commit: { message: "no patch" }, files: [] });
    }
    if (url.startsWith(`${base}contents/`)) {
      const content = files[url.slice(`${base}contents/`.length)];
      if (content !== undefined) {
        const binary = String.fromCharCode(...new TextEncoder().encode(content));
        return Response.json({ sha: await gitBlobSha(content), encoding: "base64", content: btoa(binary) });
      }
    }
    if (url === `${base}git/trees/HEAD?recursive=1`) {
      const tree = await Promise.all(Object.entries(files).map(async ([path, content]) => (
        { path, type: "blob", sha: await gitBlobSha(content) }
      )));
      return Response.json({ sha: "tree", truncated: false, tree });
    }
    return new Response("not found", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function bindings(overrides: Json = {}) {
  const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));
  const isWrite = (sql: string) => !/^\s*SELECT\b/i.test(sql);
  return {
    ...env,
    GITHUB_TOKEN: "synthetic-token",
    GITHUB_WEBHOOK_SECRET: SECRET,
    AI: {
      run: async (_model: string, { text }: { text: string[] }) => {
        // The running number makes each embedding's vector distinct.
        return { data: text.map((t) => [embedded.push(t)]) };
      },
    },
    VECTORIZE: {
      getByIds: async (ids: string[]) => ids.flatMap((id) => vectors.get(id) ?? []),
      upsert: async (batch: Vector[]) => {
        writes.push("vectorize upsert");
        for (const vector of batch) vectors.set(vector.id, vector);
      },
      deleteByIds: async (ids: string[]) => {
        writes.push("vectorize delete");
        for (const id of ids) vectors.delete(id);
      },
    },
    DB_FTS: {
      prepare: (sql: string) => {
        if (isWrite(sql)) writes.push(`d1 ${sql}`);
        return env.DB_FTS.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements),
    },
    ISSUE_STORE: {
      idFromName: () => "global",
      get: () => ({
        fetch: async (request: Request) => {
          if (request.method !== "GET") writes.push(`store ${request.method} ${request.url}`);
          return store.fetch(request);
        },
      }),
    },
    ...overrides,
  };
}

async function sign(body: string, secret = SECRET): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return "sha256=" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface DeliveryOptions {
  /** `null` sends no CF-Connecting-IP header. */
  ip?: string | null;
  /** `null` sends no signature header. */
  signature?: string | null;
  env?: Json;
}

async function deliver(event: string, payload: Json, options: DeliveryOptions = {}): Promise<Response> {
  const body = JSON.stringify({ repository: { full_name: repo, default_branch: "main" }, ...payload });
  const headers = new Headers({ "X-GitHub-Event": event });
  if (options.ip !== null) headers.set("CF-Connecting-IP", options.ip ?? GITHUB_IP);
  const signature = options.signature === undefined ? await sign(body) : options.signature;
  if (signature !== null) headers.set("X-Hub-Signature-256", signature);
  const ctx = createExecutionContext();
  const request = new Request("https://rag.example.com/webhooks/github", { method: "POST", body, headers });
  const response = await worker.fetch(request, bindings(options.env) as never, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const issue = (fields: Json = {}): Json => ({
  number: 1, title: "Issue title", body: "aardvark", state: "open", labels: [], milestone: null, assignees: [],
  created_at: T0, updated_at: T0, html_url: `https://github.com/${repo}/issues/1`, ...fields,
});

const release = (fields: Json = {}): Json => ({
  id: 1, tag_name: "v1.0.0", name: "Release title", body: "aardvark", prerelease: false,
  created_at: T0, published_at: T0, html_url: `https://github.com/${repo}/releases/v1.0.0`, ...fields,
});

const commit = (id: string, changes: { added?: string[]; modified?: string[]; removed?: string[] }): Json => ({
  id, added: [], modified: [], removed: [], ...changes,
});

const push = (commits: Json[], fields: Json = {}) =>
  deliver("push", { ref: "refs/heads/main", head_commit: commits.at(-1), commits, ...fields });

/** Vector IDs the sparse index returns for a one-word query within this test's repo. */
const search = async (word: string, filter: FtsFilter = {}) =>
  (await queryFts(env.DB_FTS, word, 50, { repo, ...filter })).map((hit) => hit.vectorId).sort();

const sparseRows = async () =>
  (await env.DB_FTS.prepare("SELECT vector_id, type, number, commit_sha, file_path, file_status FROM search_docs WHERE repo = ?")
    .bind(repo)
    .all<{ vector_id: string; type: string; number: number; commit_sha: string; file_path: string; file_status: string }>()).results;

const stored = (path: string, params: Record<string, string>) =>
  env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"))
    .fetch(new Request(`http://store/${path}?${new URLSearchParams({ repo, ...params })}`));

async function expectNothingWritten() {
  expect(writes).toEqual([]);
  expect(embedded).toEqual([]);
  expect(vectors.size).toBe(0);
  expect(await sparseRows()).toEqual([]);
}

describe("webhook ingestion R-1: request verification", () => {
  it("answers 403 and writes nothing when the sender is outside GitHub's hook ranges", async () => {
    // Just past the /25, then the addresses next to either end of the /49.
    const outside = [
      "192.0.2.128", "198.51.100.10", "::ffff:192.0.2.128",
      "2001:db8:a:7fff:ffff:ffff:ffff:ffff", "2001:db8:b::", "2001:db8::1",
    ];
    for (const ip of outside) {
      expect((await deliver("issues", { action: "opened", issue: issue() }, { ip })).status, ip).toBe(403);
    }
    await expectNothingWritten();
  });

  // The last address of the /25, bare and IPv4-mapped, then both ends of the /49.
  it.each([
    "192.0.2.127", "::ffff:192.0.2.127", "2001:db8:a:8000::", "2001:DB8:A:FFFF:FFFF:FFFF:FFFF:FFFF",
  ])("indexes the same delivery from inside GitHub's hook ranges (%s)", async (ip) => {
    expect((await deliver("issues", { action: "opened", issue: issue() }, { ip })).status).toBe(202);
    expect(await search("aardvark")).toEqual([await vectorId(repo, 1)]);
  });

  it("answers 403 and writes nothing when the sender address is unreadable", async () => {
    for (const ip of ["", "unknown", "192.0.2", "2001:db8:a:8000"]) {
      expect((await deliver("issues", { action: "opened", issue: issue() }, { ip })).status, ip).toBe(403);
    }
    await expectNothingWritten();
  });

  it("indexes a delivery without CF-Connecting-IP, still requiring the signature", async () => {
    const payload = { action: "opened", issue: issue() };
    expect((await deliver("issues", payload, { ip: null, signature: null })).status).toBe(401);
    await expectNothingWritten();
    expect((await deliver("issues", payload, { ip: null })).status).toBe(202);
    expect(await search("aardvark")).toEqual([await vectorId(repo, 1)]);
  });

  it("answers 500 and writes nothing when the secret is unset", async () => {
    for (const unset of [undefined, ""]) {
      const response = await deliver("issues", { action: "opened", issue: issue() }, { env: { GITHUB_WEBHOOK_SECRET: unset } });
      expect(response.status).toBe(500);
    }
    await expectNothingWritten();
  });

  it("answers 401 and writes nothing when the signature is missing or does not match", async () => {
    const signatures = [null, "", "sha256=" + "0".repeat(64), await sign("another body")];
    for (const signature of signatures) {
      const response = await deliver("issues", { action: "opened", issue: issue() }, { signature });
      expect(response.status, String(signature)).toBe(401);
    }
    await expectNothingWritten();
  });
});

describe("webhook ingestion R-2: events handled", () => {
  const comment = () => ({
    id: 7, body: "A comment long enough to index", user: { login: "synthetic-user" }, created_at: T0, updated_at: T0,
  });

  it.each([
    ["issues", "issue", () => ({ action: "opened", issue: issue() }), () => vectorId(repo, 1)],
    ["pull_request", "pull_request", () => ({ action: "opened", pull_request: issue() }), () => vectorId(repo, 1)],
    ["release", "release", () => ({ action: "published", release: release() }), () => releaseVectorId(repo, "v1.0.0")],
    ["push", "doc", () => ({ ref: "refs/heads/main", commits: [commit("c1", { added: ["README.md"] })] }), () => docVectorId(repo, "README.md")],
    ["issue_comment", "issue_comment", () => ({ action: "created", issue: issue(), comment: comment() }), () => issueCommentVectorId(repo, 7)],
    ["pull_request_review", "pr_review", () => ({ action: "submitted", pull_request: issue(), review: { ...comment(), state: "approved", submitted_at: T0 } }), () => prReviewVectorId(repo, 7)],
    ["pull_request_review_comment", "pr_review_comment", () => ({ action: "created", pull_request: issue(), comment: comment() }), () => prReviewCommentVectorId(repo, 7)],
  ])("indexes the %s event", async (event, type, payload, id) => {
    files["README.md"] = "Readme";
    const response = await deliver(event, payload());
    expect(response.status).toBe(202);
    expect(((await response.json()) as Json).action).not.toBe("ignored");
    expect((await sparseRows()).map((row) => [row.vector_id, row.type])).toEqual([[await id(), type]]);
    expect([...vectors.keys()]).toEqual([await id()]);
  });

  it.each(["star", "ping", "discussion", "issues_extra"])("ignores the %s event and writes nothing", async (event) => {
    // The payload carries what the handled events read, so a misrouted delivery would index it.
    const response = await deliver(event, {
      action: "created", issue: issue(), pull_request: issue(), release: release(), comment: comment(), review: comment(),
      ref: "refs/heads/main", commits: [commit("c1", { added: ["README.md"] })],
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ event, action: "ignored" });
    await expectNothingWritten();
    expect(githubReads).toEqual([]);
  });
});

describe("webhook ingestion R-3: issues, PRs and releases", () => {
  const surfaces = [
    {
      name: "issue", event: "issues", title: "Issue title",
      payload: (action: string, fields: Json) => ({ action, issue: issue(fields) }),
      id: () => vectorId(repo, 1), record: () => stored("issue", { number: "1" }),
      sibling: { number: 2 }, siblingId: () => vectorId(repo, 2),
      siblingRecord: () => stored("issue", { number: "2" }),
    },
    {
      name: "pull request", event: "pull_request", title: "Issue title",
      payload: (action: string, fields: Json) => ({ action, pull_request: issue(fields) }),
      id: () => vectorId(repo, 1), record: () => stored("issue", { number: "1" }),
      sibling: { number: 2 }, siblingId: () => vectorId(repo, 2),
      siblingRecord: () => stored("issue", { number: "2" }),
    },
    {
      name: "release", event: "release", title: "Release title",
      payload: (action: string, fields: Json) => ({ action, release: release(fields) }),
      id: () => releaseVectorId(repo, "v1.0.0"), record: () => stored("release", { tag_name: "v1.0.0" }),
      sibling: { tag_name: "v2.0.0" }, siblingId: () => releaseVectorId(repo, "v2.0.0"),
      siblingRecord: () => stored("release", { tag_name: "v2.0.0" }),
    },
  ];

  it.each(surfaces)("re-embeds an edited $name body and updates both indexes and the store", async (s) => {
    await deliver(s.event, s.payload("created", {}));
    const id = await s.id();
    expect(await search("aardvark")).toEqual([id]);
    const before = vectors.get(id)!.values;

    const response = await deliver(s.event, s.payload("edited", { body: "buffalo" }));

    expect(response.status).toBe(202);
    expect(embedded).toEqual([`${s.title}\n\naardvark`, `${s.title}\n\nbuffalo`]);
    expect([...vectors.keys()]).toEqual([id]);
    expect(vectors.get(id)!.values).not.toEqual(before);
    expect(await search("buffalo")).toEqual([id]);
    expect(await search("aardvark")).toEqual([]);
    expect(((await (await s.record()).json()) as { bodyHash: string }).bodyHash).toBe(await computeBodyHash(s.title, "buffalo"));
  });

  it("follows a metadata-only change in both indexes without embedding", async () => {
    await deliver("issues", { action: "opened", issue: issue({ labels: [{ name: "memo" }] }) });
    const id = await vectorId(repo, 1);
    const before = vectors.get(id)!.values;

    const metadata = { state: "closed", labels: [{ name: "ready" }], milestone: { title: "M1" }, assignees: [{ login: "synthetic-user" }], updated_at: T1 };
    await deliver("issues", { action: "labeled", issue: issue(metadata) });

    expect(embedded).toHaveLength(1);
    expect(vectors.get(id)!.values).toEqual(before);
    expect(vectors.get(id)!.metadata).toMatchObject({ state: "closed", labels: "ready", milestone: "M1", assignees: "synthetic-user" });
    expect(await search("aardvark", { labels: ["memo"] })).toEqual([]);
    expect(await search("aardvark", { labels: ["ready"], state: "closed", milestone: "M1", assignee: "synthetic-user" })).toEqual([id]);
  });

  it.each(surfaces)("removes a deleted $name from both indexes and the store and leaves the others", async (s) => {
    await deliver(s.event, s.payload("created", {}));
    await deliver(s.event, s.payload("created", s.sibling));
    expect(await search("aardvark")).toEqual([await s.id(), await s.siblingId()].sort());

    const response = await deliver(s.event, s.payload("deleted", {}));

    expect(response.status).toBe(202);
    expect([...vectors.keys()]).toEqual([await s.siblingId()]);
    expect(await search("aardvark")).toEqual([await s.siblingId()]);
    expect((await s.record()).status).toBe(404);
    expect((await s.siblingRecord()).status).toBe(200);
    expect(embedded).toHaveLength(2);
  });

  it("indexes a release re-created with the same tag and body after its deletion", async () => {
    const id = await releaseVectorId(repo, "v1.0.0");
    await deliver("release", { action: "published", release: release() });
    await deliver("release", { action: "deleted", release: release() });
    expect(await search("aardvark")).toEqual([]);

    const response = await deliver("release", { action: "published", release: release({ id: 2 }) });

    expect(((await response.json()) as Json).result).toMatchObject({ embedded: true, skippedUnchanged: false });
    expect([...vectors.keys()]).toEqual([id]);
    expect(await search("aardvark")).toEqual([id]);
  });
});

describe("webhook ingestion R-6: push diffs", () => {
  beforeEach(() => {
    files["README.md"] = "Readme";
    commitDetails.c1 = {
      sha: "c1", commit: { message: "First commit" },
      files: [
        { filename: "src/app.ts", status: "modified", patch: "@@ patch app" },
        { filename: "README.md", status: "added", patch: "@@ patch readme" },
      ],
    };
    commitDetails.c2 = {
      sha: "c2", commit: { message: "Second commit" },
      files: [
        { filename: "src/app.ts", status: "modified", patch: "@@ patch app again" },
        { filename: "src/gone.py", status: "removed", patch: "@@ patch gone" },
      ],
    };
  });
  const commits = () => [
    commit("c1", { modified: ["src/app.ts"], added: ["README.md"] }),
    commit("c2", { modified: ["src/app.ts"], removed: ["src/gone.py"] }),
  ];
  const diffs = async () => (await sparseRows()).filter((row) => row.type === "diff");

  it("indexes one diff per file of each commit pushed to the default branch", async () => {
    expect((await push(commits())).status).toBe(202);

    const rows = await diffs();
    expect(rows.map((row) => [row.commit_sha, row.file_path, row.file_status]).sort()).toEqual([
      ["c1", "README.md", "added"],
      ["c1", "src/app.ts", "modified"],
      ["c2", "src/app.ts", "modified"],
      ["c2", "src/gone.py", "removed"],
    ]);
    expect([...vectors.values()].filter((v) => v.metadata.type === "diff").map((v) => v.id).sort())
      .toEqual(rows.map((row) => row.vector_id).sort());
    expect(embedded).toEqual(expect.arrayContaining([
      "First commit\n\nsrc/app.ts\n\n@@ patch app",
      "First commit\n\nREADME.md\n\n@@ patch readme",
      "Second commit\n\nsrc/app.ts\n\n@@ patch app again",
      "Second commit\n\nsrc/gone.py\n\n@@ patch gone",
    ]));
  });

  it("indexes nothing for a push to another ref", async () => {
    for (const ref of ["refs/heads/feature", "refs/heads/main2", "refs/heads/feature/main", "refs/tags/main"]) {
      const response = await push(commits(), { ref });
      expect(response.status, ref).toBe(202);
      expect(((await response.json()) as Json).action, ref).toBe("ignored");
    }
    await expectNothingWritten();
    expect(githubReads).toEqual([]);
  });

  it("takes the default branch from the repository, not from a fixed name", async () => {
    const repository = { full_name: repo, default_branch: "trunk" };
    await push(commits(), { repository, ref: "refs/heads/main" });
    await expectNothingWritten();

    await push(commits(), { repository, ref: "refs/heads/trunk" });
    expect(await diffs()).toHaveLength(4);
  });
});

describe("webhook ingestion R-7: push docs", () => {
  const docRows = async () => (await sparseRows()).filter((row) => row.type === "doc").map((row) => row.vector_id).sort();

  it("indexes added docs and re-indexes modified ones with their new content", async () => {
    files = { "README.md": "aardvark", "docs/guide.md": "索引 buffalo", "src/app.ts": "aardvark" };
    await push([commit("c1", { added: ["README.md", "docs/guide.md", "src/app.ts"] })]);
    const readme = await docVectorId(repo, "README.md");
    const guide = await docVectorId(repo, "docs/guide.md");
    expect(await docRows()).toEqual([readme, guide].sort());
    expect([...vectors.keys()].sort()).toEqual([readme, guide].sort());
    expect(embedded).toEqual(["README.md\n\naardvark", "docs/guide.md\n\n索引 buffalo"]);
    const before = vectors.get(readme)!.values;

    files["README.md"] = "cheetah";
    await push([commit("c2", { modified: ["README.md"] })]);

    expect(embedded.slice(2)).toEqual(["README.md\n\ncheetah"]);
    expect(vectors.get(readme)!.values).not.toEqual(before);
    expect(await search("cheetah")).toEqual([readme]);
    expect(await search("aardvark")).toEqual([]);
    expect(await search("buffalo")).toEqual([guide]);
    expect((await stored("doc", { path: "README.md" })).status).toBe(200);
  });

  it("reads a pushed doc whose path has #, ?, % and a space from its encoded URL", async () => {
    const path = "docs/a b/50%20#1?.md";
    files = { "docs/a%20b/50%2520%231%3F.md": "aardvark" };

    await push([commit("c1", { added: [path] })]);

    const id = await docVectorId(repo, path);
    expect(await search("aardvark")).toEqual([id]);
    expect(vectors.get(id)!.metadata.doc_path).toBe(path);
    expect((await stored("doc", { path })).status).toBe(200);
  });

  it("leaves a pushed doc, with or without a BOM, unchanged for the next cron", async () => {
    files = { "README.md": "aardvark", "docs/bom.md": "\uFEFFbuffalo" };
    await push([commit("c1", { added: ["README.md", "docs/bom.md"] })]);
    expect(embedded).toHaveLength(2);
    // One read per doc and one for the commit: the SHA costs no extra call.
    expect(githubReads).toHaveLength(3);
    githubReads = [];

    const cron = bindings();
    await pollDocs(repo, cron as never, cron.ISSUE_STORE.get() as never);

    expect(githubReads).toEqual([`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`]);
    expect(embedded).toHaveLength(2);
    for (const [path, content] of Object.entries(files)) {
      expect(((await (await stored("doc", { path })).json()) as { blobSha: string }).blobSha, path).toBe(await gitBlobSha(content));
    }
  });

  it("keeps a doc a later commit of the same push adds back", async () => {
    files["README.md"] = "aardvark";
    await push([commit("c1", { added: ["README.md"] })]);
    files["README.md"] = "buffalo";

    const response = await push([commit("c2", { removed: ["README.md"] }), commit("c3", { added: ["README.md"] })]);

    expect(((await response.json()) as Json).docs).toEqual({ addedOrModified: 1, removed: 0, embedded: 1, deleted: 0, failed: 0 });
    const id = await docVectorId(repo, "README.md");
    expect(await search("buffalo")).toEqual([id]);
    expect([...vectors.keys()]).toEqual([id]);
    expect((await stored("doc", { path: "README.md" })).status).toBe(200);
  });

  it.each(["added", "modified"])("drops a doc a later commit of the same push removes after it was %s", async (kind) => {
    // Still served, so indexing it by mistake would succeed and show.
    files["README.md"] = "aardvark";
    if (kind === "modified") await push([commit("c1", { added: ["README.md"] })]);
    embedded = [];

    const response = await push([commit("c2", { [kind]: ["README.md"] }), commit("c3", { removed: ["README.md"] })]);

    expect(((await response.json()) as Json).docs).toEqual({ addedOrModified: 0, removed: 1, embedded: 0, deleted: 1, failed: 0 });
    expect(embedded).toEqual([]);
    expect(await docRows()).toEqual([]);
    expect(vectors.size).toBe(0);
    expect((await stored("doc", { path: "README.md" })).status).toBe(404);
  });
});
