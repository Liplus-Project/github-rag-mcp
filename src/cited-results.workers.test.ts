/**
 * `cites` edges and `cited_results` (issue #404): what a body's references leave in
 * the edge table, what a search returns from them, and what they must not change.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyD1Migrations, env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteClient } from "../mcp-server/server/remote-client.js";
import { upsertFtsRow } from "./fts.js";
import { backfillIssueEdges, deleteEdgesForVector, indexIssueEdges, queryCitedItems, queryNeighbors, upsertEdges } from "./graph.js";
import { createRagMcpServer } from "./mcp.js";
import { issueCommentVectorId, vectorId, wikiDocVectorId } from "./pipeline/vector-id.js";
import type { Env, IssueRecord } from "./types.js";

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
afterEach(() => {
  vi.restoreAllMocks();
});

const AT = "2026-01-01T00:00:00Z";

/** Index an issue / PR the way ingestion leaves it: its row and its edges. */
async function item(repo: string, number: number, body: string, type: "issue" | "pull_request" = "issue") {
  await upsertFtsRow(env.DB_FTS, {
    vectorId: await vectorId(repo, number), repo, type, number, state: "open", labels: "", milestone: "",
    assignees: "", updatedAt: AT, content: `Title ${number}\n\n${body}`,
  });
  await indexIssueEdges(env.DB_FTS, repo, number, body);
}

async function comment(repo: string, number: number, commentId: number, content: string) {
  await upsertFtsRow(env.DB_FTS, {
    vectorId: await issueCommentVectorId(repo, commentId), repo, type: "issue_comment", number, commentId,
    state: "active", labels: "", milestone: "", assignees: "", updatedAt: AT, content,
  });
}

const edges = async (repo: string, number: number) =>
  (
    await env.DB_FTS.prepare("SELECT dst_slug, edge_kind FROM doc_edges WHERE src_vector_id = ? ORDER BY rowid")
      .bind(await vectorId(repo, number))
      .all<{ dst_slug: string; edge_kind: string }>()
  ).results.map((e) => `${e.edge_kind} ${e.dst_slug}`);

interface Ranked {
  id: string; repo: string; type: string; number: number;
  comment_id?: number; doc_path?: string; file_path?: string; commit_sha?: string;
}

/** Search with the dense ranker returning `ranked` in order; collects the SQL sent. */
async function search(
  ranked: Ranked[],
  args: Record<string, unknown> = {},
  opts: { failCited?: boolean; principal?: number; rerankScores?: number[] } = {},
) {
  const sql: string[] = [];
  const bindings = {
    ...env,
    AI: {
      run: async (model: string) =>
        model.includes("reranker")
          ? { response: (opts.rerankScores ?? []).map((score, id) => ({ id, score })) }
          : { data: [[0.1]] },
    },
    VECTORIZE: {
      query: async () => ({
        matches: ranked.map(({ id, ...meta }, i) => ({ id, score: 1 - i / 100, metadata: { ...meta, updated_at: AT } })),
      }),
    },
    DB_FTS: {
      prepare: (query: string) => {
        sql.push(query);
        if (opts.failCited && query.includes("doc_edges e")) throw new Error("synthetic edge read failure");
        return env.DB_FTS.prepare(query);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements),
    },
  } as unknown as Env;
  const handler = createMcpHandler(() => createRagMcpServer(bindings), { route: "/mcp", legacy: "reject" });
  const remote = createRemoteClient({
    workerUrl: "https://synthetic.example",
    clientVersion: "test",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("host", new URL(request.url).host);
      return handler(new Request(request, { headers }), bindings, {
        props: { githubUserId: opts.principal ?? 9404, accessToken: "synthetic-test-only" },
      } as never);
    }) as typeof fetch,
  });
  const result = (await remote.callTool("search", { query: "absentneedle words", rerank: false, ...args })) as any;
  const history = async (trace_id: string) =>
    JSON.parse(((await remote.callTool("memory_history", { trace_id })) as any).content[0].text).data;
  expect(result.isError ?? false).toBe(false);
  return { found: JSON.parse(result.content[0].text) as Record<string, any>, sql, history };
}

const issueHit = async (repo: string, number: number): Promise<Ranked> => ({
  id: await vectorId(repo, number), repo, type: "issue", number,
});
const cited = (found: Record<string, any>) => found.cited_results.map((c: any) => [`${c.repo}#${c.number}`, c.cited_by]);

describe("cites edges", () => {
  it("records the body's other references as cites and keeps the typed edge for a shared target", async () => {
    const repo = "t/cites-write";
    const body = "Follows #2, t/other#9 and #3.\n\n## Related Issues\n- depends-on: #3 — see #4";
    expect(await indexIssueEdges(env.DB_FTS, repo, 1, body)).toBe(4);
    expect((await edges(repo, 1)).sort()).toEqual([
      `cites ${repo}#2`, `cites ${repo}#4`, "cites t/other#9", `depends-on ${repo}#3`,
    ]);
    // An edit replaces them, and deleting the target removes the edge to it.
    await indexIssueEdges(env.DB_FTS, repo, 1, "Only #2 and #5.");
    await deleteEdgesForVector(env.DB_FTS, await vectorId(repo, 5));
    expect(await edges(repo, 1)).toEqual([`cites ${repo}#2`]);
  });

  it("writes every edge of a body citing hundreds of items in one batch of two statements", async () => {
    const repo = "t/cites-many";
    const batches: number[] = [];
    const db = {
      prepare: (query: string) => env.DB_FTS.prepare(query),
      batch: (statements: D1PreparedStatement[]) => {
        batches.push(statements.length);
        return env.DB_FTS.batch(statements);
      },
    } as unknown as D1Database;
    await indexIssueEdges(db, repo, 1, Array.from({ length: 300 }, (_, i) => `#${i + 2}`).join(" "));
    expect(await edges(repo, 1)).toHaveLength(300);
    expect(batches).toEqual([2]);
  });

  it("is rebuilt from the indexed body, the same on a second run", async () => {
    const repo = "t/cites-backfill";
    await item(repo, 1, "See #2.\n\n## Related Issues\n- similar: #3");
    const whole = await edges(repo, 1);
    expect(whole).toHaveLength(2);
    await env.DB_FTS.prepare("DELETE FROM doc_edges WHERE repo = ?").bind(repo).run();
    for (let run = 0; run < 2; run++) {
      expect(await backfillIssueEdges(env.DB_FTS, repo, { maxChars: 8000 })).toMatchObject({ processed: 1, edgesWritten: 2 });
      expect(await edges(repo, 1)).toEqual(whole);
    }
  });

  it("is not followed by the graph_expand traversal, in either direction or as a middle step", async () => {
    const repo = "t/cites-traversal";
    // 1 -cites-> 2 -similar-> 3 and 4 -cites-> 1; only the typed step is walkable.
    await indexIssueEdges(env.DB_FTS, repo, 1, "See #2.");
    await indexIssueEdges(env.DB_FTS, repo, 2, "## Related Issues\n- similar: #3");
    await indexIssueEdges(env.DB_FTS, repo, 4, "See #1.");
    expect(await queryNeighbors(env.DB_FTS, [await vectorId(repo, 1)], { hops: 2 })).toEqual([]);
    const from3 = await queryNeighbors(env.DB_FTS, [await vectorId(repo, 3)], { hops: 2 });
    expect(from3.map((n) => [n.vectorId, n.path?.map((e) => e.kind)])).toEqual([[await vectorId(repo, 2), ["similar"]]]);
  });
});

describe("queryCitedItems", () => {
  const row = (repo: string, number: number, score: number, type = "issue") => ({ repo, number, score, type });

  it("orders by the summed score of the citing rows, then by the best-ranked one", async () => {
    const repo = "t/cited-order";
    await item(repo, 1, "See #11 and #12.");
    await item(repo, 2, "See #13.");
    await item(repo, 3, "See #13 and #14.");
    for (const n of [11, 12, 13, 14]) await item(repo, n, "x");
    const rows = [row(repo, 1, 0.5), row(repo, 2, 0.3), row(repo, 3, 0.3)];
    const found = await queryCitedItems(env.DB_FTS, rows, [], 5);
    expect(found.map((c) => [c.number, c.cited_by])).toEqual([
      [13, [`${repo}#2`, `${repo}#3`]], [11, [`${repo}#1`]], [12, [`${repo}#1`]], [14, [`${repo}#3`]],
    ]);
    expect((await queryCitedItems(env.DB_FTS, rows, [], 2)).map((c) => c.number)).toEqual([13, 11]);
  });

  it("follows outbound references only, and not wiki mentions or targets that are not indexed", async () => {
    const repo = "t/cited-direction";
    await item(repo, 1, "See #2 and #99.");
    await item(repo, 2, "x");
    await item(repo, 3, "See #1.");
    await upsertEdges(env.DB_FTS, await wikiDocVectorId(repo, "a"), repo, "a", [
      { dstVectorId: await vectorId(repo, 3), dstSlug: "b", edgeKind: "mention" },
    ]);
    const found = await queryCitedItems(env.DB_FTS, [row(repo, 1, 0.5), row(repo, 0, 0.4, "wiki_doc")], [], 5);
    expect(found.map((c) => c.number)).toEqual([2]);
  });

  it("starts from the five best-ranked issues / PRs, passing over other rows without counting them", async () => {
    const repo = "t/cited-start";
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await item(repo, n, `See #${n + 20}.`);
      await item(repo, n + 20, "x");
    }
    const others = ["doc", "diff", "wiki_doc", "release", "doc"].map((type) => row(repo, 0, 0.9, type));
    const found = await queryCitedItems(
      env.DB_FTS,
      [...others, row(repo, 1, 0.6, "issue_comment"), row(repo, 2, 0.5), others[0], ...[3, 4, 5, 6].map((n) => row(repo, n, 0.1))],
      [],
      10,
    );
    expect(found.map((c) => c.number)).toEqual([21, 22, 23, 24, 25]);
  });

  it("leaves out only what a returned row stands for", async () => {
    const repo = "t/cited-returned";
    await item(repo, 1, "See #2, #7 and #8.");
    for (const n of [2, 7, 8]) await item(repo, n, "x");
    const ranked = [row(repo, 1, 0.5), row(repo, 8, 0.4, "issue_comment"), row(repo, 2, 0.3)];
    // #2 is ranked, a starting point even, but was cut from the results.
    const found = await queryCitedItems(env.DB_FTS, ranked, ranked.slice(0, 2), 5);
    expect(found.map((c) => c.number).sort()).toEqual([2, 7]);
  });

  it("looks up both tables by index", async () => {
    const repo = "t/cited-plan";
    let plan: string[] = [];
    const db = {
      prepare: (query: string) => ({
        bind: (...values: string[]) => ({
          all: async () => {
            const res = await env.DB_FTS.prepare(`EXPLAIN QUERY PLAN ${query}`).bind(...values).all<{ detail: string }>();
            plan = res.results.map((p) => p.detail);
            return { results: [] };
          },
        }),
      }),
    } as unknown as D1Database;
    await queryCitedItems(db, [row(repo, 1, 0.5), row(repo, 2, 0.4)], [], 5);
    expect(plan).toEqual([
      expect.stringMatching(/^SEARCH e USING INDEX .*\(src_vector_id=\?\)/),
      expect.stringMatching(/^SEARCH d USING INDEX .*\(vector_id=\?\)/),
    ]);
  });
});

describe("cited_results in a search response", () => {
  it("is returned by default with url, stored title, type and citing items, from typed and cites edges", async () => {
    const repo = "t/cited-search";
    const other = "t/cited-search-other";
    await item(repo, 1, `See ${other}#7.\n\n## Related Issues\n- similar: #2`);
    await item(repo, 2, "x", "pull_request");
    await item(other, 7, "x");
    const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));
    const record: Partial<IssueRecord> = {
      repo: other, number: 7, type: "issue", state: "open", title: "Stored title", labels: [], milestone: "",
      assignees: [], bodyHash: "h", createdAt: AT, updatedAt: AT,
    };
    const stored = await store.fetch(new Request("http://store/upsert", { method: "POST", body: JSON.stringify(record) }));
    expect(stored.ok).toBe(true);

    // The filter picks the starting rows; a cited item of another repository still comes back.
    const { found, sql } = await search([await issueHit(repo, 1)], { repo });
    expect(found.results).toHaveLength(1);
    expect(found.cited_results).toHaveLength(2);
    expect(found.cited_results).toEqual(expect.arrayContaining([
      { repo: other, number: 7, title: "Stored title", type: "issue", url: `https://github.com/${other}/issues/7`, updated_at: AT, cited_by: [`${repo}#1`] },
      { repo, number: 2, title: `${repo}#2`, type: "pull_request", url: `https://github.com/${repo}/issues/2`, updated_at: AT, cited_by: [`${repo}#1`] },
    ]));
    expect(sql.filter((q) => q.includes("doc_edges"))).toHaveLength(1);
    expect(found).not.toHaveProperty("graph_results");
  });

  it("starts from the issue a comment row belongs to", async () => {
    const repo = "t/cited-comment";
    await item(repo, 1, "See #2.");
    await item(repo, 2, "x");
    await comment(repo, 1, 4041, "x");
    const { found } = await search([
      { id: await issueCommentVectorId(repo, 4041), repo, type: "issue_comment", number: 1, comment_id: 4041 },
    ]);
    expect(cited(found)).toEqual([[`${repo}#2`, [`${repo}#1`]]]);
  });

  it("starts below the docs and diffs that fill the top rows, and below top_k", async () => {
    const repo = "t/cited-below";
    await item(repo, 1, "See #3.");
    await item(repo, 2, "See #1 and #4.");
    for (const n of [3, 4]) await item(repo, n, "x");
    const docs = [1, 2, 3, 4, 5, 6].map((n): Ranked => ({
      id: `cited-below-${n}`, repo, number: 0, type: n % 2 ? "doc" : "diff",
      ...(n % 2 ? { doc_path: `docs/${n}.md` } : { file_path: `src/${n}.ts`, commit_sha: "c" }),
    }));
    const { found } = await search([...docs, await issueHit(repo, 1), await issueHit(repo, 2)], { top_k: 2 });
    expect(found.results.map((r: any) => r.type)).toEqual(["doc", "diff"]);
    // #1 is a starting point and is cited by #2; neither is in results, so it comes back.
    expect(cited(found)).toEqual([[`${repo}#3`, [`${repo}#1`]], [`${repo}#1`, [`${repo}#2`]], [`${repo}#4`, [`${repo}#2`]]]);
  });

  it("orders by the rerank score when the reranker ran, and by the fused score when it did not", async () => {
    const repo = "t/cited-rerank";
    for (const n of [1, 2, 3]) await item(repo, n, `See #${n === 1 ? 11 : 12}.`);
    for (const n of [11, 12]) await item(repo, n, "x");
    const hits = [await issueHit(repo, 1), await issueHit(repo, 2), await issueHit(repo, 3)];
    // Fused: two nearly equal scores outweigh one. Reranked: #1 alone outweighs both.
    expect(cited((await search(hits)).found).map(([slug]: [string]) => slug)).toEqual([`${repo}#12`, `${repo}#11`]);
    const rerankScores = [0.9, 0.2, 0.1];
    const { found } = await search(hits, { rerank: true }, { rerankScores });
    expect(found.rerank_applied).toBe(true);
    expect(cited(found).map(([slug]: [string]) => slug)).toEqual([`${repo}#11`, `${repo}#12`]);
  });

  it("is empty without a query when no candidate is an issue or PR", async () => {
    const { found, sql } = await search([{ id: "d:cited-none", repo: "t/cited-none", type: "doc", number: 0 }]);
    expect(found.cited_results).toEqual([]);
    expect(sql.some((q) => q.includes("doc_edges"))).toBe(false);
  });

  it("is absent from sparse_only, scan and fetch", async () => {
    const repo = "t/cited-modes";
    await item(repo, 1, "citedmodesneedle, see #2.");
    await item(repo, 2, "x");
    const sparse = await search([], { query: "citedmodesneedle", repo, fusion: "sparse_only" });
    expect(sparse.found.count).toBe(1);
    const scan = await search([], { query: "", repo });
    const fetched = await search([], { vector_ids: [await vectorId(repo, 1)] });
    expect([scan.found.mode, fetched.found.mode]).toEqual(["scan", "fetch"]);
    for (const { found, sql } of [sparse, scan, fetched]) {
      expect(found).not.toHaveProperty("cited_results");
      expect(sql.some((q) => q.includes("doc_edges"))).toBe(false);
    }
  });

  it("leaves results, graph_results and the saved trace as they are without cites edges", async () => {
    const repo = "t/cited-unchanged";
    await item(repo, 1, "See #2.\n\n## Related Issues\n- similar: #3");
    await item(repo, 2, "## Related Issues\n- similar: #4");
    await item(repo, 3, "See #5.");
    for (const n of [4, 5]) await item(repo, n, "x");
    const hits = [await issueHit(repo, 1)];
    const args = { repo, graph_expand: true, graph_hops: 2 };
    // Per-call values: the trace itself, and the activation each saved trace adds.
    const stable = ({ trace_id: _t, timestamp: _s, cited_results: _c, ...rest }: Record<string, any>) =>
      JSON.parse(JSON.stringify(rest, (key, value) => (key === "activation" ? undefined : value)));

    const withCites = await search(hits, args, { principal: 94041 });
    expect(cited(withCites.found).map(([slug]: [string]) => slug).sort()).toEqual([`${repo}#2`, `${repo}#3`]);
    const trace = await withCites.history(withCites.found.trace_id);
    expect(JSON.stringify(trace)).not.toContain("cited_results");
    expect(trace.sources).toHaveLength(2);

    await env.DB_FTS.prepare("DELETE FROM doc_edges WHERE repo = ? AND edge_kind = 'cites'").bind(repo).run();
    const without = await search(hits, args, { principal: 94042 });
    expect(without.found.graph_results.map((g: any) => g.number)).toEqual([3]);
    expect(stable(withCites.found)).toEqual(stable(without.found));
  });

  it("leaves the search and its trace intact when it cannot be built", async () => {
    const repo = "t/cited-failure";
    await item(repo, 1, "See #2.");
    await item(repo, 2, "x");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { found } = await search([await issueHit(repo, 1)], {}, { failCited: true });
    expect(found).toMatchObject({ count: 1, feedback_available: true });
    expect(found).not.toHaveProperty("cited_results");
  });
});
