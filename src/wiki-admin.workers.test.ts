/**
 * `/admin/backfill-wiki` through the Worker's entry, sharing its cursor with the
 * wiki cron, over a real D1 and IssueStore. GitHub's wiki is the only stand-in.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "./index.js";

const TOKEN = "synthetic-admin-token";
/** 45 listed pages and Home, which sorts first: more than the largest pass holds. */
const LISTED = Array.from({ length: 45 }, (_, i) => `p${String(i).padStart(2, "0")}`);
const PAGES = ["Home", ...LISTED];

/** Pages whose content was requested, in order. */
let requested: string[];

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => {
  requested = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes(".wiki.git/info/refs")) return new Response("refs");
    if (url.endsWith("/wiki/_pages")) {
      const repo = new URL(url).pathname.replace("/wiki/_pages", "");
      return new Response(LISTED.map((p) => `<a href="${repo}/wiki/${p}">${p}</a>`).join("\n"));
    }
    const page = url.match(/^https:\/\/raw\.githubusercontent\.com\/wiki\/.+\/([^/]+)\.md$/)?.[1];
    if (!page) throw new Error(`unexpected request: ${url}`);
    requested.push(page);
    return new Response(`Body of ${page}.`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function bindings(repo: string): never {
  return {
    ...env,
    DB_FTS: env.DB_FTS,
    ISSUE_STORE: env.ISSUE_STORE,
    GITHUB_TOKEN: TOKEN,
    POLL_REPOS: repo,
    AI: { run: async () => ({ data: [[0.1]] }) },
    VECTORIZE: { upsert: async () => undefined, deleteByIds: async () => undefined },
  } as never;
}

async function backfill(repo: string, query = ""): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://rag.example.com/admin/backfill-wiki?repo=${repo}${query}`, {
      method: "POST",
      headers: { GITHUB_TOKEN: TOKEN },
    }),
    bindings(repo),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function pass(repo: string, query = ""): Promise<{ pages: string[]; summary: Record<string, unknown> }> {
  requested = [];
  const response = await backfill(repo, query);
  expect(response.status).toBe(200);
  return { summary: (await response.json()) as Record<string, unknown>, pages: requested };
}

async function cron(repo: string): Promise<string[]> {
  requested = [];
  const ctx = createExecutionContext();
  await worker.scheduled(
    { cron: "45 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
    bindings(repo),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return requested;
}

describe("/admin/backfill-wiki", () => {
  it("answers done once repeated passes have covered and indexed every page", async () => {
    const repo = "synthetic/wiki-done";
    const seen: string[] = [];
    let done = false;
    for (let calls = 0; !done && calls < 10; calls++) {
      const { pages, summary } = await pass(repo, "&limit=40");
      seen.push(...pages);
      done = summary.done === true;
      expect(done).toBe(seen.length >= PAGES.length);
    }
    expect(done).toBe(true);
    expect(new Set(seen)).toEqual(new Set(PAGES));
    const indexed = await env.DB_FTS.prepare("SELECT doc_path FROM search_docs WHERE repo = ? AND type = 'wiki_doc'")
      .bind(repo).all<{ doc_path: string }>();
    expect(indexed.results.map((r) => r.doc_path).sort()).toEqual([...PAGES].sort());

    // Unchanged pages cost one request each, so limit alone bounds these passes.
    expect((await pass(repo, "&cursor=")).pages).toEqual(PAGES.slice(0, 20));
    expect((await pass(repo, "&cursor=&limit=1")).pages).toEqual(PAGES.slice(0, 1));
    expect((await pass(repo, "&cursor=&limit=40")).pages).toEqual(PAGES.slice(0, 40));
  });

  it("shares the cursor with the cron, in both directions", async () => {
    const repo = "synthetic/wiki-cursor";
    expect((await pass(repo, "&limit=5")).pages).toEqual(PAGES.slice(0, 5));
    const byCron = await cron(repo);
    expect(byCron).toEqual(PAGES.slice(5, 5 + byCron.length));
    expect(byCron.length).toBeGreaterThan(0);
    expect((await pass(repo, "&limit=3")).pages).toEqual(PAGES.slice(5 + byCron.length, 8 + byCron.length));
  });

  it("starts at a given cursor, and at the head for an empty one", async () => {
    const repo = "synthetic/wiki-start";
    expect((await pass(repo, "&limit=2&cursor=p09")).pages).toEqual(["p10", "p11"]);
    expect((await pass(repo, "&limit=2")).pages).toEqual(["p12", "p13"]);
    expect((await pass(repo, "&limit=2&cursor=")).pages).toEqual(["Home", "p00"]);
  });

  it.each(["0", "41", "-1", "2.5", "many", ""])("refuses limit=%s with 400, without a request", async (limit) => {
    expect((await backfill("synthetic/wiki-refused", `&limit=${limit}`)).status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
