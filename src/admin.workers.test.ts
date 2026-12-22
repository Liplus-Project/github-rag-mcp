/**
 * Admin endpoints through the Worker's own entry (issue #345): authentication for
 * all of them, plus the two that live in the entry itself, `/admin/diff-watermark`
 * and `/admin/reset-hashes`, against a real D1 and the IssueStore Durable Object.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "./index.js";
import entrySource from "./index.ts?raw";
import { upsertFtsRow } from "./fts.js";

const TOKEN = "synthetic-admin-token";
const AT = "2026-01-01T00:00:00Z";

/** Every admin path. Compared with the entry's source below, so a new one cannot skip these tests. */
const ADMIN_PATHS = [
  "/admin/backfill-doc-sparse",
  "/admin/backfill-edges",
  "/admin/backfill-fts-segments",
  "/admin/backfill-issue-index",
  "/admin/backfill-issue-state",
  "/admin/backfill-source-identities",
  "/admin/backfill-wiki",
  "/admin/diff-watermark",
  "/admin/doc-sparse-stats",
  "/admin/purge-legacy-vectors",
  "/admin/reset-hashes",
];
/** Takes `repo` as an optional filter: without it, it walks every repository. */
const REPO_OPTIONAL = "/admin/backfill-fts-segments";

/** Bindings and network an endpoint reached. Empty means it did no work. */
let touched: string[];

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => {
  touched = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    touched.push("fetch");
    return new Response("no network in this test", { status: 500 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function bindings(workerToken: string | undefined): Record<string, unknown> {
  const bound: Record<string, unknown> = { ...env, GITHUB_TOKEN: workerToken };
  for (const name of ["DB_FTS", "ISSUE_STORE", "VECTORIZE", "AI"]) {
    const value = (env as unknown as Record<string, unknown>)[name];
    Object.defineProperty(bound, name, {
      enumerable: false,
      get() {
        touched.push(name);
        return value;
      },
    });
  }
  return bound;
}

async function call(
  pathAndQuery: string,
  opts: { method?: string; token?: string; workerToken?: string | null } = {},
): Promise<Response> {
  const { method = "POST", token, workerToken = TOKEN } = opts;
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://rag.example.com${pathAndQuery}`, {
      method,
      headers: token === undefined ? {} : { GITHUB_TOKEN: token },
    }),
    bindings(workerToken ?? undefined) as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const admin = (pathAndQuery: string) => call(pathAndQuery, { token: TOKEN });

const store = () => env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));

async function put(path: string, record: unknown): Promise<void> {
  const response = await store().fetch(
    new Request(`http://store${path}`, { method: "POST", body: JSON.stringify(record) }),
  );
  expect(response.status).toBe(200);
}

async function read<T>(path: string, params: Record<string, string>): Promise<T | null> {
  const response = await store().fetch(
    new Request(`http://store${path}?${new URLSearchParams(params)}`),
  );
  if (response.status === 404) return null;
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

const watermark = (repo: string) =>
  read<{ lastPolledAt: string; etag?: string }>("/watermark", { repo });

describe("admin endpoint authentication", () => {
  it("covers every admin path the entry routes", () => {
    const routed = [...entrySource.matchAll(/"(\/admin\/[^"]+)"/g)].map((m) => m[1]);
    expect([...new Set(routed)].sort()).toEqual(ADMIN_PATHS);
  });

  describe.each(ADMIN_PATHS)("%s", (path) => {
    const target = `${path}?repo=synthetic/auth&type=doc&since=${AT}`;

    it.each([
      ["no header", undefined],
      ["an empty header", ""],
      ["another token", "synthetic-other-token"],
      ["a prefix of the token", TOKEN.slice(0, -1)],
      ["the token with a suffix", `${TOKEN}x`],
      ["the token in another case", TOKEN.toUpperCase()],
    ])("answers 401 to %s and does nothing", async (_label, token) => {
      const response = await call(target, { token });
      expect(response.status).toBe(401);
      expect(touched).toEqual([]);
    });

    it.each([
      ["unset", null],
      ["empty", ""],
    ])("answers 401 while the Worker's token is %s", async (_label, workerToken) => {
      for (const token of [undefined, "", "undefined", TOKEN]) {
        expect((await call(target, { token, workerToken })).status).toBe(401);
      }
      expect(touched).toEqual([]);
    });

    it("does not run on GET, even with the token", async () => {
      const response = await call(target, { method: "GET", token: TOKEN });
      expect(response.status).toBe(404);
      expect(touched).toEqual([]);
    });

    it("lets the matching token through", async () => {
      expect((await admin(target)).status).not.toBe(401);
      expect(touched).not.toEqual([]);
    });
  });

  it.each(ADMIN_PATHS.filter((path) => path !== REPO_OPTIONAL))(
    "%s answers 400 without repo",
    async (path) => {
      expect((await admin(`${path}?type=doc&since=${AT}`)).status).toBe(400);
      expect(touched).not.toContain("fetch");
    },
  );
});

describe("/admin/diff-watermark", () => {
  const forward = (repo: string) => `diffs:${repo}`;
  const backfill = (repo: string) => `diffs_backfill:${repo}`;

  async function seed(repo: string): Promise<void> {
    await put("/watermark", { repo: forward(repo), lastPolledAt: "2026-03-01T00:00:00.000Z" });
    await put("/watermark", {
      repo: backfill(repo),
      lastPolledAt: "2025-03-01T00:00:00.000Z",
      etag: "done:synthetic",
    });
  }

  it.each([
    ["no phase", "", "forward"],
    ["phase=forward", "&phase=forward", "forward"],
    ["phase=backfill", "&phase=backfill", "backfill"],
  ])("with %s moves only that phase to since", async (label, query, phase) => {
    const repo = `synthetic/watermark-${label.replace(/\W/g, "-")}`;
    await seed(repo);
    const moved = phase === "forward" ? forward(repo) : backfill(repo);
    const other = phase === "forward" ? backfill(repo) : forward(repo);
    const otherBefore = await watermark(other);

    const since = encodeURIComponent("2026-02-03T09:00:00+09:00");
    const response = await admin(`/admin/diff-watermark?repo=${repo}&since=${since}${query}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      repo,
      phase,
      watermarkKey: moved,
      lastPolledAt: "2026-02-03T00:00:00.000Z",
    });
    expect((await watermark(moved))?.lastPolledAt).toBe("2026-02-03T00:00:00.000Z");
    expect(await watermark(other)).toEqual(otherBefore);
  });

  it.each([
    ["a missing since", ""],
    ["an empty since", "&since="],
    ["an unparsable since", "&since=yesterday"],
    ["an unknown phase", `&since=${AT}&phase=sideways`],
  ])("answers 400 to %s and moves nothing", async (label, query) => {
    const repo = `synthetic/watermark-${label.replace(/\W/g, "-")}`;
    await seed(repo);
    const before = [await watermark(forward(repo)), await watermark(backfill(repo))];

    expect((await admin(`/admin/diff-watermark?repo=${repo}${query}`)).status).toBe(400);

    expect([await watermark(forward(repo)), await watermark(backfill(repo))]).toEqual(before);
  });
});

describe("/admin/reset-hashes", () => {
  const WATERMARKS = ["", "releases:", "docs:", "comments:"];
  /** A word only this repository's row holds. */
  const word = (repo: string) => repo.replace(/\W/g, "");

  async function seed(repo: string): Promise<void> {
    await put("/upsert", {
      repo, number: 1, type: "issue", state: "open", title: "Synthetic", labels: [],
      milestone: "", assignees: [], bodyHash: "issue-hash", createdAt: AT, updatedAt: AT,
    });
    await put("/upsert-release", {
      repo, tagName: "v1", name: "Synthetic", body: "Synthetic", prerelease: false,
      bodyHash: "release-hash", createdAt: AT, publishedAt: AT,
    });
    await put("/upsert-doc", { repo, path: "docs/a.md", blobSha: "blob", updatedAt: AT });
    for (const prefix of WATERMARKS) {
      await put("/watermark", { repo: `${prefix}${repo}`, lastPolledAt: AT, etag: "etag" });
    }
    await upsertFtsRow(env.DB_FTS, {
      vectorId: `${repo}#1`, repo, type: "issue", number: 1, state: "open", labels: "",
      milestone: "", assignees: "", updatedAt: AT, content: `synthetic ${word(repo)}`,
    });
  }

  async function state(repo: string) {
    const count = async (sql: string, value: string) =>
      (await env.DB_FTS.prepare(sql).bind(value).first<{ n: number }>())?.n;
    return {
      issueHash: (await read<{ bodyHash: string }>("/issue", { repo, number: "1" }))?.bodyHash,
      releaseHash: (await read<{ bodyHash: string }>("/release", { repo, tag_name: "v1" }))?.bodyHash,
      doc: (await read<{ blobSha: string }>("/doc", { repo, path: "docs/a.md" }))?.blobSha,
      watermarks: await Promise.all(
        WATERMARKS.map(async (prefix) => (await watermark(`${prefix}${repo}`)) !== null),
      ),
      rows: await count("SELECT COUNT(*) AS n FROM search_docs WHERE repo = ?", repo),
      // The index itself, not through search_docs: a join would hide what it left behind.
      matches: await count(
        "SELECT COUNT(*) AS n FROM search_docs_nat_fts_v3 WHERE search_docs_nat_fts_v3 MATCH ?",
        word(repo),
      ),
    };
  }

  const SEEDED = {
    issueHash: "issue-hash", releaseHash: "release-hash", doc: "blob",
    watermarks: [true, true, true, true], rows: 1, matches: 1,
  };

  it("clears one repository's hashes, doc records, watermarks and FTS5 rows, and no other's", async () => {
    const repo = "synthetic/reset-target";
    const neighbour = "synthetic/reset-neighbour";
    await seed(repo);
    await seed(neighbour);
    expect(await state(repo)).toEqual(SEEDED);

    const response = await admin(`/admin/reset-hashes?repo=${repo}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ repo });
    expect(await state(repo)).toEqual({
      issueHash: "", releaseHash: "", doc: undefined,
      watermarks: [false, false, false, false], rows: 0, matches: 0,
    });
    expect(await state(neighbour)).toEqual(SEEDED);
  });
});
