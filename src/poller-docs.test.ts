import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Env, DocRecord } from "./types.js";

// `pollDocs` fans out to the embed pipeline (Contents API + Workers AI +
// Vectorize + D1 + Store DO) and to the D1 FTS teardown helper. What is under
// test here is the *reap* — the delete fan-out and its per-run budget — so the
// embed entry point and the teardown helper are replaced with controllable
// fakes and only the Git Trees API call reaches the stubbed global fetch.
// `docVectorId` and the rest of `./pipeline.js` stay real.
const { processAndUpsertDocMock, deleteFtsRowMock } = vi.hoisted(() => ({
  processAndUpsertDocMock: vi.fn(),
  deleteFtsRowMock: vi.fn(),
}));

vi.mock("./pipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pipeline.js")>();
  return { ...actual, processAndUpsertDoc: processAndUpsertDocMock };
});

vi.mock("./fts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fts.js")>();
  return { ...actual, deleteFtsRow: deleteFtsRowMock };
});

const { pollDocs } = await import("./poller.js");
const { docVectorId } = await import("./pipeline.js");

const REPO = "acme/widgets";
const WATERMARK_KEY = `docs:${REPO}`;
const TREE_URL = `https://api.github.com/repos/${REPO}/git/trees/HEAD?recursive=1`;
const CONTENTS_PREFIX = `https://api.github.com/repos/${REPO}/contents/`;

/** Constant mirrored from `src/poller.ts`. */
const DELETE_BUDGET = 5;

/**
 * Stub the global fetch with a fake Git Trees API returning `paths` as blobs.
 *
 * `etag` is what the response carries; `expectNotModified` makes the stub assert
 * the conditional-request contract by returning 304 when the poller sends back
 * the matching `If-None-Match`.
 */
function stubTree(
  paths: string[],
  etag = 'W/"tree-1"',
  opts: { failContent?: boolean } = {},
) {
  const conditionalHits: string[] = [];
  /** Doc paths whose content the poller actually fetched this run. */
  const contentFetches: string[] = [];

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(CONTENTS_PREFIX)) {
      contentFetches.push(url.slice(CONTENTS_PREFIX.length));
      if (opts.failContent) throw new Error("simulated Contents API outage");
      return Response.json({ content: btoa("# doc body"), encoding: "base64" });
    }
    if (url !== TREE_URL) {
      throw new Error(`unexpected fetch in docs stub: ${url}`);
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const sent = headers["If-None-Match"];
    if (sent) conditionalHits.push(sent);
    if (sent === etag) {
      return new Response(null, { status: 304 });
    }
    return new Response(
      JSON.stringify({
        sha: "treesha",
        truncated: false,
        tree: paths.map((path) => ({ path, type: "blob", sha: `blob-${path}` })),
      }),
      { status: 200, headers: { "Content-Type": "application/json", ETag: etag } },
    );
  });

  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, conditionalHits, contentFetches };
}

/**
 * In-memory IssueStore stand-in covering the docs surface: the record list the
 * poller diffs against, the docs watermark row holding the tree ETag, and the
 * per-path DELETE the reap issues.
 */
function makeDocStore(seed: DocRecord[] = [], etag?: string) {
  const records = new Map<string, DocRecord>(seed.map((d) => [d.path, d]));
  const watermarks = new Map<string, { lastPolledAt: string; etag?: string }>();
  if (etag !== undefined) {
    watermarks.set(WATERMARK_KEY, { lastPolledAt: "2026-08-01T00:00:00Z", etag });
  }
  const deletes: string[] = [];
  let failDelete = false;

  const stub = {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.method === "GET" && path === "/docs") {
        return Response.json([...records.values()]);
      }
      if (request.method === "GET" && path === "/watermark") {
        const key = url.searchParams.get("repo") ?? "";
        const wm = watermarks.get(key);
        if (!wm) return new Response("not found", { status: 404 });
        return Response.json({ repo: key, ...wm });
      }
      if (request.method === "POST" && path === "/watermark") {
        const body = (await request.json()) as {
          repo: string;
          lastPolledAt: string;
          etag?: string;
        };
        watermarks.set(body.repo, { lastPolledAt: body.lastPolledAt, etag: body.etag });
        return new Response("ok");
      }
      if (request.method === "DELETE" && path === "/doc") {
        if (failDelete) {
          failDelete = false;
          return new Response("store down", { status: 500 });
        }
        const docPath = url.searchParams.get("path") ?? "";
        deletes.push(docPath);
        records.delete(docPath);
        return new Response("ok");
      }
      return new Response("ok");
    },
  };

  return {
    stub: stub as unknown as DurableObjectStub,
    records,
    deletes,
    /** Answer the next DELETE with the 500 the real store returns on an error. */
    failNextDelete: () => {
      failDelete = true;
    },
    etag: () => watermarks.get(WATERMARK_KEY)?.etag,
  };
}

function makeDocEnv() {
  const vectorDeletes: string[] = [];
  const deleteByIds = vi.fn(async (ids: string[]) => {
    vectorDeletes.push(...ids);
  });
  const env = {
    GITHUB_TOKEN: "test-token",
    VECTORIZE: { deleteByIds },
    DB_FTS: {} as unknown,
  } as unknown as Env;
  return { env, vectorDeletes };
}

/** A stored doc whose blob SHA matches what `stubTree` reports, so it is
 *  "unchanged" and never enters the embed path. */
const stored = (path: string): DocRecord => ({
  repo: REPO,
  path,
  blobSha: `blob-${path}`,
  updatedAt: "2026-08-01T00:00:00Z",
});

/** A stored doc whose blob SHA is stale, so the poller sees it as changed and
 *  routes it into the embed path. */
const staleStored = (path: string): DocRecord => ({
  ...stored(path),
  blobSha: "blob-outdated",
});

beforeEach(() => {
  processAndUpsertDocMock.mockReset();
  processAndUpsertDocMock.mockResolvedValue({ embedded: true, failed: false });
  deleteFtsRowMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("poller: pollDocs content fetch", () => {
  it("reads a changed doc whose path has #, ?, % and a space from its encoded URL", async () => {
    const path = "docs/a b/50%20#1?.md";
    const store = makeDocStore([staleStored(path)]);
    const { contentFetches } = stubTree([path]);

    await pollDocs(REPO, makeDocEnv().env, store.stub);

    expect(contentFetches).toEqual(["docs/a%20b/50%2520%231%3F.md"]);
    expect(processAndUpsertDocMock).toHaveBeenCalledTimes(1);
    expect(processAndUpsertDocMock.mock.calls[0]).toContain(path);
  });
});

describe("poller: pollDocs delete fan-out", () => {
  it("reaps only the doc absent from the tree, on all three surfaces", async () => {
    // One doc still in the store, gone from the tree. All three surfaces are
    // keyed to the same `docVectorId`, and the surviving doc is left alone.
    stubTree(["docs/keep.md"]);
    const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")]);
    const { env, vectorDeletes } = makeDocEnv();

    await pollDocs(REPO, env, store.stub);

    const goneId = await docVectorId(REPO, "docs/gone.md");

    expect(store.deletes).toEqual(["docs/gone.md"]);
    expect(vectorDeletes).toEqual([goneId]);
    expect(deleteFtsRowMock).toHaveBeenCalledTimes(1);
    expect(deleteFtsRowMock.mock.calls[0][1]).toBe(goneId);
    expect(store.records.has("docs/keep.md")).toBe(true);
  });

  it("keeps tearing down the FTS5 row when Vectorize fails", async () => {
    // The surfaces are torn down independently: a Vectorize failure must not
    // leave the FTS5 row, the one users actually retrieve, behind.
    stubTree(["docs/keep.md"]);
    const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")]);
    const { env } = makeDocEnv();
    (env.VECTORIZE.deleteByIds as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("vectorize down"),
    );

    await pollDocs(REPO, env, store.stub);

    expect(deleteFtsRowMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the store record when another surface failed to delete", async () => {
    // Deletion candidates are read from the store. Dropping the record while the
    // FTS5 row survived stranded that row for good, and the deleted doc kept
    // answering searches (issue #282).
    for (const fail of ["vector", "fts"] as const) {
      stubTree(["docs/keep.md"]);
      const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")]);
      const { env } = makeDocEnv();
      if (fail === "vector") {
        (env.VECTORIZE.deleteByIds as ReturnType<typeof vi.fn>).mockRejectedValue(
          new Error("vectorize down"),
        );
      } else {
        deleteFtsRowMock.mockRejectedValueOnce(new Error("d1 down"));
      }

      await pollDocs(REPO, env, store.stub);

      expect(store.deletes).toEqual([]);
      expect(store.records.has("docs/gone.md")).toBe(true);
    }
  });

  it("retries a half-deleted doc on the next run until every surface is gone", async () => {
    const PRIOR_ETAG = 'W/"tree-prior"';
    const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")], PRIOR_ETAG);
    const { env, vectorDeletes } = makeDocEnv();
    deleteFtsRowMock.mockRejectedValueOnce(new Error("d1 down"));

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);

    // The tree ETag is held, or the next run would answer 304 and never reach
    // the reap at all.
    expect(store.etag()).toBe(PRIOR_ETAG);

    const second = stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);

    const goneId = await docVectorId(REPO, "docs/gone.md");
    expect(second.conditionalHits).toEqual([PRIOR_ETAG]);
    expect(deleteFtsRowMock).toHaveBeenCalledTimes(2);
    expect(deleteFtsRowMock.mock.calls[1][1]).toBe(goneId);
    expect(vectorDeletes).toEqual([goneId, goneId]);
    expect(store.deletes).toEqual(["docs/gone.md"]);
    expect(store.etag()).toBe('W/"tree-1"');
  });

  it("retries a doc on the next run when the store answers its DELETE with 500", async () => {
    // The store reports a failure as a 500 response, not as a throw. Counting it
    // as deleted advanced the ETag, and the 304 that followed hid the record
    // left behind (issue #413).
    const PRIOR_ETAG = 'W/"tree-prior"';
    const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")], PRIOR_ETAG);
    const { env } = makeDocEnv();
    store.failNextDelete();

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);

    expect(store.records.has("docs/gone.md")).toBe(true);
    expect(store.etag()).toBe(PRIOR_ETAG);

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);

    expect(store.records.has("docs/gone.md")).toBe(false);
    expect(store.etag()).toBe('W/"tree-1"');
  });

  it("leaves the reap alone when nothing was deleted", async () => {
    stubTree(["docs/keep.md"]);
    const store = makeDocStore([stored("docs/keep.md")]);
    const { env, vectorDeletes } = makeDocEnv();

    await pollDocs(REPO, env, store.stub);

    expect(store.deletes).toEqual([]);
    expect(vectorDeletes).toEqual([]);
    expect(deleteFtsRowMock).not.toHaveBeenCalled();
  });
});

describe("poller: pollDocs delete budget", () => {
  it("caps deletions per run and drains the rest on later runs", async () => {
    // The case that raised the issue: a single PR removed 66 `.md` files, all of
    // which land on the next run. Unbounded, that is 3 subrequests x 66 in one
    // LIGHT_CRON invocation shared with pollRepo and pollReleases (issue #203).
    const deletedPaths = Array.from(
      { length: DELETE_BUDGET * 2 + 1 },
      (_, i) => `docs/gone-${String(i).padStart(2, "0")}.md`,
    );
    const store = makeDocStore([stored("docs/keep.md"), ...deletedPaths.map(stored)]);
    const { env } = makeDocEnv();

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);
    expect(store.deletes).toHaveLength(DELETE_BUDGET);

    // Monotonic drain: a reaped doc's store row is gone, so the leftover set
    // only shrinks. No path is reaped twice and none is skipped.
    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);
    expect(store.deletes).toHaveLength(DELETE_BUDGET * 2);

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);
    expect(store.deletes).toHaveLength(deletedPaths.length);

    expect([...store.deletes].sort()).toEqual([...deletedPaths].sort());
    expect(new Set(store.deletes).size).toBe(deletedPaths.length);
    expect(store.records.has("docs/keep.md")).toBe(true);
    expect(store.records.size).toBe(1);
  });

  it("holds the tree ETag back while deletions are outstanding", async () => {
    // Advancing the ETag with a backlog left would make the next run answer 304
    // and return before it ever looks at `deletedDocs` — the drain would stall
    // until the tree happened to change again (issue #203).
    const deletedPaths = Array.from(
      { length: DELETE_BUDGET + 1 },
      (_, i) => `docs/gone-${i}.md`,
    );
    const store = makeDocStore([stored("docs/keep.md"), ...deletedPaths.map(stored)]);
    const { env } = makeDocEnv();

    stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);
    expect(store.deletes).toHaveLength(DELETE_BUDGET);
    expect(store.etag()).toBeUndefined();

    // Next run: the poller sends no If-None-Match, so it sees the tree again and
    // reaps the leftover.
    const { conditionalHits } = stubTree(["docs/keep.md"]);
    await pollDocs(REPO, env, store.stub);
    expect(conditionalHits).toEqual([]);
    expect(store.deletes).toHaveLength(deletedPaths.length);

    // Backlog cleared — now the ETag is allowed to advance.
    expect(store.etag()).toBe('W/"tree-1"');
  });

  it("advances the tree ETag when the reap finished inside its budget", async () => {
    stubTree(["docs/keep.md"]);
    const store = makeDocStore([stored("docs/keep.md"), stored("docs/gone.md")]);
    const { env } = makeDocEnv();

    await pollDocs(REPO, env, store.stub);

    expect(store.deletes).toEqual(["docs/gone.md"]);
    expect(store.etag()).toBe('W/"tree-1"');
  });
});

describe("poller: pollDocs ETag hold on embed failure", () => {
  // The hole issue #211 closed. Both per-run caps held the tree ETag back, but a
  // failed embed did not — and a failed embed leaves exactly the same leftover: a
  // doc still absent from the retrieval surfaces. Storing the fresh ETag made the
  // next run answer 304 and return before `changedEntries` was even computed, so
  // the doc waited for some *other* file in the repo to change.
  const PRIOR_ETAG = 'W/"tree-prior"';

  it("holds the prior ETag when a doc failed to embed", async () => {
    stubTree(["docs/broken.md"]);
    const store = makeDocStore([staleStored("docs/broken.md")], PRIOR_ETAG);
    const { env } = makeDocEnv();
    processAndUpsertDocMock.mockResolvedValue({ embedded: false, failed: true });

    await pollDocs(REPO, env, store.stub);

    expect(processAndUpsertDocMock).toHaveBeenCalledTimes(1);
    expect(store.etag()).toBe(PRIOR_ETAG);
  });

  it("holds the prior ETag when the content fetch threw", async () => {
    // The `catch` arm of the loop counts as a failure too — same leftover.
    const store = makeDocStore([staleStored("docs/broken.md")], PRIOR_ETAG);
    const { env } = makeDocEnv();
    stubTree(["docs/broken.md"], 'W/"tree-1"', { failContent: true });

    await pollDocs(REPO, env, store.stub);

    expect(processAndUpsertDocMock).not.toHaveBeenCalled();
    expect(store.etag()).toBe(PRIOR_ETAG);
  });

  it("re-detects the failed doc on the next run, which is what the hold buys", async () => {
    const store = makeDocStore([staleStored("docs/broken.md")], PRIOR_ETAG);
    const { env } = makeDocEnv();
    processAndUpsertDocMock.mockResolvedValue({ embedded: false, failed: true });

    stubTree(["docs/broken.md"]);
    await pollDocs(REPO, env, store.stub);

    // Next run: the held ETag does not match the tree (this run proved that by
    // getting a 200 for it), so the tree comes back 200 and the doc — whose
    // `blobSha` the failed embed never advanced — is changed again.
    const second = stubTree(["docs/broken.md"]);
    processAndUpsertDocMock.mockClear();
    processAndUpsertDocMock.mockResolvedValue({ embedded: true, failed: false });
    await pollDocs(REPO, env, store.stub);

    expect(second.conditionalHits).toEqual([PRIOR_ETAG]);
    expect(second.contentFetches).toEqual(["docs/broken.md"]);
    expect(processAndUpsertDocMock).toHaveBeenCalledTimes(1);
    // Nothing left behind now, so the ETag is finally allowed to advance.
    expect(store.etag()).toBe('W/"tree-1"');
  });

  it("advances the ETag when every changed doc embedded cleanly", async () => {
    const store = makeDocStore([staleStored("docs/ok.md")], PRIOR_ETAG);
    const { env } = makeDocEnv();
    const { contentFetches } = stubTree(["docs/ok.md"]);

    await pollDocs(REPO, env, store.stub);

    expect(contentFetches).toEqual(["docs/ok.md"]);
    expect(store.etag()).toBe('W/"tree-1"');
  });
});
