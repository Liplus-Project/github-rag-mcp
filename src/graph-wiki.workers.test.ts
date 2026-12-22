/**
 * Wiki mention edges and the `graph_expand` switch (issue #349): the edges a page
 * leaves when it is indexed, their bulk rebuild through the admin endpoint, and a
 * search that does not ask for the graph.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteClient } from "../mcp-server/server/remote-client.js";
import worker from "./index.js";
import { createRagMcpServer } from "./mcp.js";
import { processAndUpsertWikiDoc } from "./pipeline/embed-doc.js";
import { wikiDocVectorId } from "./pipeline/vector-id.js";
import type { Env } from "./types.js";

const TOKEN = "synthetic-admin-token";

/** Model names the embedding side was asked for, and SQL sent to D1. */
let aiCalls: string[];
let sql: string[];
let bindings: Env;

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => {
  aiCalls = [];
  sql = [];
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
  bindings = {
    ...env,
    GITHUB_TOKEN: TOKEN,
    AI: {
      run: async (model: string) => {
        aiCalls.push(model);
        return { data: [[0.1]] };
      },
    },
    VECTORIZE: { upsert: async () => undefined, query: async () => ({ matches: [] }) },
    DB_FTS: {
      prepare: (query: string) => {
        sql.push(query);
        return env.DB_FTS.prepare(query);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements),
    },
  } as unknown as Env;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Index one page the way the wiki poller does; `listed` is the wiki's page list. */
async function indexPage(repo: string, slug: string, body: string, listed: string[] = []): Promise<void> {
  const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));
  const result = await processAndUpsertWikiDoc(
    bindings, store as unknown as DurableObjectStub, repo, slug, "md", body, listed,
  );
  expect(result.embedded).toBe(true);
}

interface EdgeRow {
  src_vector_id: string;
  dst_vector_id: string;
  src_slug: string;
  dst_slug: string;
  edge_kind: string;
}

async function edgeRows(repo: string): Promise<EdgeRow[]> {
  const rows = await env.DB_FTS.prepare(
    `SELECT src_vector_id, dst_vector_id, src_slug, dst_slug, edge_kind
       FROM doc_edges WHERE repo = ? ORDER BY src_slug, dst_slug`,
  ).bind(repo).all<EdgeRow>();
  return rows.results;
}

const edges = async (repo: string) =>
  (await edgeRows(repo)).map((e) => `${e.src_slug} -${e.edge_kind}-> ${e.dst_slug}`);

describe("wiki mention edges at indexing", () => {
  it("links a page to each known slug its body mentions, by the target's vector ID", async () => {
    const repo = "synthetic/mention-basic";
    await indexPage(repo, "alpha-decision", "First page.");
    await indexPage(repo, "beta-decision", "Second page.");
    await indexPage(repo, "gamma-decision", "Never mentioned.");
    await indexPage(repo, "source", "Follows [[alpha-decision]] and beta-decision; alpha-decision again.");

    const src = await wikiDocVectorId(repo, "source");
    expect(await edgeRows(repo)).toEqual([
      {
        src_vector_id: src, dst_vector_id: await wikiDocVectorId(repo, "alpha-decision"),
        src_slug: "source", dst_slug: "alpha-decision", edge_kind: "mention",
      },
      {
        src_vector_id: src, dst_vector_id: await wikiDocVectorId(repo, "beta-decision"),
        src_slug: "source", dst_slug: "beta-decision", edge_kind: "mention",
      },
    ]);
    // Matching only: the one model call per page is its embedding.
    expect(aiCalls).toHaveLength(4);
  });

  it("does not link a slug that is only part of a longer one, the page itself, or an unknown slug", async () => {
    const repo = "synthetic/mention-boundary";
    await indexPage(repo, "decision", "Short slug.");
    await indexPage(repo, "decision-structure", "Longer slug.");
    await indexPage(repo, "source", "See decision-structure, source and no-such-page.");
    expect(await edges(repo)).toEqual(["source -mention-> decision-structure"]);
  });

  it("does not link a page of another repository", async () => {
    await indexPage("synthetic/mention-elsewhere", "foreign-page", "Elsewhere.");
    await indexPage("synthetic/mention-here", "source", "See foreign-page.");
    expect(await edges("synthetic/mention-here")).toEqual([]);
  });

  // Issue #354: the source is unchanged afterwards, so no later run would add the edge.
  it("links a listed page the wiki cron has not indexed yet", async () => {
    const repo = "synthetic/mention-listed";
    vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes(".wiki.git/info/refs")) return new Response("refs");
      if (url.endsWith("/wiki/_pages")) {
        return new Response(["early", "later-page"].map((p) => `<a href="/${repo}/wiki/${p}">${p}</a>`).join("\n"));
      }
      const page = url.match(/\/([^/]+)\.md$/)?.[1] ?? "";
      const body: Record<string, string> = { Home: "Start.", early: "See later-page and no-such-page.", "later-page": "End." };
      return page in body ? new Response(body[page]) : new Response("not found", { status: 404 });
    });
    const ctx = createExecutionContext();
    await worker.scheduled(
      { cron: "45 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
      { ...bindings, POLL_REPOS: repo } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(await edgeRows(repo)).toEqual([{
      src_vector_id: await wikiDocVectorId(repo, "early"), dst_vector_id: await wikiDocVectorId(repo, "later-page"),
      src_slug: "early", dst_slug: "later-page", edge_kind: "mention",
    }]);
  });

  it("replaces a page's edges when it is indexed again", async () => {
    const repo = "synthetic/mention-replace";
    await indexPage(repo, "alpha-decision", "First page.");
    await indexPage(repo, "beta-decision", "Second page, after alpha-decision.");
    await indexPage(repo, "source", "See alpha-decision.");
    await indexPage(repo, "source", "See beta-decision.");
    expect(await edges(repo)).toEqual([
      "beta-decision -mention-> alpha-decision",
      "source -mention-> beta-decision",
    ]);
  });
});

describe("/admin/backfill-edges for the wiki", () => {
  async function rebuild(query: string): Promise<unknown> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://rag.example.com/admin/backfill-edges?${query}`, {
        method: "POST",
        headers: { GITHUB_TOKEN: TOKEN },
      }),
      bindings as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    return response.json();
  }

  it("rebuilds every page's edges from the indexed bodies, the same on a second run", async () => {
    const repo = "synthetic/mention-rebuild";
    const neighbour = "synthetic/mention-rebuild-neighbour";
    for (const target of [repo, neighbour]) {
      await indexPage(target, "alpha-decision", "First page.");
      await indexPage(target, "beta-decision", "Second page, after alpha-decision.");
      await indexPage(target, "source", "See alpha-decision and beta-decision.");
    }
    const whole = await edges(repo);
    expect(whole).toHaveLength(3);
    // One page's edges are gone in both, and one page here holds an edge its body does not state.
    await env.DB_FTS.prepare("DELETE FROM doc_edges WHERE src_slug = 'source' AND repo IN (?, ?)")
      .bind(repo, neighbour).run();
    await env.DB_FTS.prepare(
      `INSERT INTO doc_edges (src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)
       VALUES (?, 'stale-target', ?, 'alpha-decision', 'stale', 'mention', '2026-01-01T00:00:00Z')`,
    ).bind(await wikiDocVectorId(repo, "alpha-decision"), repo).run();
    aiCalls = [];

    const summary = { repo, wikiPagesProcessed: 3, edgesWritten: 3, truncatedSkipped: 0 };
    expect(await rebuild(`repo=${repo}`)).toEqual(summary);
    expect(await edges(repo)).toEqual(whole);
    expect(await rebuild(`repo=${repo}&kind=wiki`)).toEqual(summary);
    expect(await edges(repo)).toEqual(whole);

    expect(await edges(neighbour)).toEqual(["beta-decision -mention-> alpha-decision"]);
    expect(aiCalls).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("leaves a page whose stored text was cut alone, and counts it", async () => {
    const repo = "synthetic/mention-truncated";
    await indexPage(repo, "alpha-decision", "First page.");
    await indexPage(repo, "long", `${"filler ".repeat(2000)}alpha-decision`);
    await indexPage(repo, "short", "See alpha-decision.");
    const whole = ["long -mention-> alpha-decision", "short -mention-> alpha-decision"];
    expect(await edges(repo)).toEqual(whole);

    expect(await rebuild(`repo=${repo}`)).toEqual({
      repo, wikiPagesProcessed: 2, edgesWritten: 1, truncatedSkipped: 1,
    });
    expect(await edges(repo)).toEqual(whole);
  });

  it("keeps an edge to a page that is not indexed while the body still mentions it", async () => {
    const repo = "synthetic/mention-unindexed";
    await indexPage(repo, "source", "See later-page.", ["source", "later-page", "gone-page"]);
    await indexPage(repo, "other", "Mentions nothing.", ["source", "later-page", "gone-page"]);
    await env.DB_FTS.prepare(
      `INSERT INTO doc_edges (src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)
       VALUES (?, 'synthetic', ?, 'other', 'gone-page', 'mention', '2026-01-01T00:00:00Z')`,
    ).bind(await wikiDocVectorId(repo, "other"), repo).run();

    await rebuild(`repo=${repo}`);
    expect(await edges(repo)).toEqual(["source -mention-> later-page"]);
  });
});

describe("graph_expand off", () => {
  async function search(args: Record<string, unknown>): Promise<Record<string, any>> {
    const handler = createMcpHandler(() => createRagMcpServer(bindings), {
      route: "/mcp",
      legacy: "reject",
    });
    const remote = createRemoteClient({
      workerUrl: "https://synthetic.example",
      clientVersion: "test",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const headers = new Headers(request.headers);
        headers.set("host", new URL(request.url).host);
        return handler(new Request(request, { headers }), bindings, {
          props: { githubUserId: 9349, accessToken: "synthetic-test-only" },
        } as never);
      }) as typeof fetch,
    });
    const result = (await remote.callTool("search", args)) as any;
    await remote.reset();
    expect(result.isError ?? false).toBe(false);
    return JSON.parse(result.content[0].text);
  }

  it("neither reads the graph nor returns graph_results, by default and when false", async () => {
    const repo = "synthetic/graph-off";
    await indexPage(repo, "alpha-decision", "Reached only through the graph.");
    await indexPage(repo, "source", "switchneedle, after alpha-decision.");
    const args = { query: "switchneedle", repo, fusion: "sparse_only", rerank: false };
    const readsGraph = () => sql.some((query) => query.includes("doc_edges"));
    const ranked = (found: Record<string, any>) =>
      found.results.map((r: any) => [r.vector_id, r.score, r.sparse_rank, r.dense_rank]);

    sql = [];
    const on = await search({ ...args, graph_expand: true });
    expect(readsGraph()).toBe(true);
    expect(on.graph_results.map((r: any) => r.wiki_path)).toEqual(["alpha-decision"]);
    expect(on.results).toHaveLength(1);

    for (const off of [args, { ...args, graph_expand: false }, { ...args, graph_hops: 2 }]) {
      sql = [];
      const found = await search(off);
      expect(readsGraph()).toBe(false);
      expect(found).not.toHaveProperty("graph_results");
      expect(found).toMatchObject({ graph_expanded: false, graph_neighbors: 0, count: on.count });
      expect(ranked(found)).toEqual(ranked(on));
    }
  });
});
