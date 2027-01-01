/**
 * Search requirements that need the whole `search` call to show (issues #358, #368).
 * A group whose name gives only R-n checks docs/requirements/hybrid-search.md; the
 * other groups name their page.
 *
 * D1 and the IssueStore are real. Vectorize has no local emulation, so it is replaced
 * by one that holds rows and applies the metadata filter it is given.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteClient } from "../mcp-server/server/remote-client.js";
import { upsertFtsRow, type FtsUpsertRow } from "./fts.js";
import { createRagMcpServer } from "./mcp.js";
import type { IssueStore } from "./store.js";
import type { Env, IssueRecord } from "./types.js";

const EMBEDDER = "@cf/baai/bge-m3";
const RERANKER = "@cf/baai/bge-reranker-base";

interface Vector {
  id: string;
  score: number;
  metadata: Record<string, string | number>;
}

/** Everything the fake Vectorize holds, and what each call reached. */
let vectors: Vector[];
let vectorQueries: number;
let vectorTopK: number[];
let aiCalls: string[];
/** Texts of each reranker call, and the score it gives the text at an index. */
let rerankedTexts: string[][];
let rerankScore: (index: number) => number;
/** D1 statements containing this text fail when they are read. */
let failingSql: string | undefined;
let sql: string[];
let bindings: Env;

const sparseQueries = () => sql.filter((q) => /\bMATCH\b/.test(q)).length;

/** Vectorize metadata filter: every field has to satisfy every operator given for it. */
function matches(metadata: Vector["metadata"], filter: Record<string, Record<string, string>> = {}): boolean {
  return Object.entries(filter).every(([field, conditions]) =>
    Object.entries(conditions).every(([operator, wanted]) => {
      const value = metadata[field];
      if (value === undefined) return false;
      if (operator === "$eq") return value === wanted;
      if (operator === "$gte") return value >= wanted;
      if (operator === "$lt") return value < wanted;
      throw new Error(`operator not supported by this fake: ${operator}`);
    }));
}

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => {
  vectors = [];
  vectorQueries = 0;
  vectorTopK = [];
  aiCalls = [];
  rerankedTexts = [];
  rerankScore = (index) => 1 / (index + 1);
  failingSql = undefined;
  sql = [];
  bindings = {
    ...env,
    DOC_SPARSE_CONTEXT_ENABLED: "false",
    AI: {
      run: async (model: string, input: { contexts?: Array<{ text: string }> }) => {
        aiCalls.push(model);
        if (model !== RERANKER) return { data: [[0.1]] };
        rerankedTexts.push(input.contexts!.map((c) => c.text));
        return { response: input.contexts!.map((_, id) => ({ id, score: rerankScore(id) })) };
      },
    },
    VECTORIZE: {
      query: async (_embedding: number[], options: { topK: number; filter?: Record<string, Record<string, string>> }) => {
        vectorQueries++;
        vectorTopK.push(options.topK);
        return {
          matches: vectors
            .filter((v) => matches(v.metadata, options.filter))
            .sort((a, b) => b.score - a.score)
            .slice(0, options.topK),
        };
      },
    },
    DB_FTS: {
      prepare: (query: string) => {
        sql.push(query);
        if (failingSql !== undefined && query.includes(failingSql)) {
          const statement = { bind: () => statement, all: async () => { throw new Error("synthetic D1 failure"); } };
          return statement;
        }
        return env.DB_FTS.prepare(query);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements),
    },
  } as unknown as Env;
});

/** Call `search` over the MCP wire, the way the bridge does. */
async function callSearch(args: Record<string, unknown>): Promise<any> {
  const handler = createMcpHandler(() => createRagMcpServer(bindings), { route: "/mcp", legacy: "reject" });
  const remote = createRemoteClient({
    workerUrl: "https://synthetic.example",
    clientVersion: "test",
    fetch: (async (input: any, init: any) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("host", new URL(request.url).host);
      return handler(new Request(request, { headers }), bindings, {
        props: { githubUserId: 9358, accessToken: "synthetic-test-only" },
      } as any);
    }) as typeof fetch,
  });
  try {
    return await remote.callTool("search", args);
  } finally {
    await remote.reset();
  }
}

/** The response of a call that has to succeed. */
async function search(args: Record<string, unknown>): Promise<any> {
  const response = await callSearch(args);
  expect(response.isError ?? false, response.content[0].text).toBe(false);
  return JSON.parse(response.content[0].text);
}

type Row = Partial<Omit<FtsUpsertRow, "vectorId" | "repo">>;

function complete(repo: string, vectorId: string, row: Row): FtsUpsertRow {
  return {
    type: "issue", state: "open", labels: "", milestone: "", assignees: "",
    updatedAt: "2026-12-01T00:00:00Z", content: `needle ${vectorId}`, ...row, repo, vectorId,
  };
}

/** Index a row on the sparse side only. */
const addSparse = (repo: string, id: string, row: Row) => upsertFtsRow(env.DB_FTS, complete(repo, id, row));

/** Index a row on the dense side only, with the metadata the embed pipeline writes. */
function addDense(repo: string, id: string, row: Row, score = 0.5, extra: Vector["metadata"] = {}): void {
  const r = complete(repo, id, row);
  const metadata: Vector["metadata"] = {
    repo, number: r.number ?? 0, type: r.type, state: r.state, labels: r.labels,
    milestone: r.milestone, assignees: r.assignees, updated_at: r.updatedAt,
  };
  if (r.docPath !== undefined) {
    metadata.doc_path = r.docPath;
  } else {
    const labels = r.labels.split(",");
    const assignees = r.assignees.split(",");
    for (let i = 0; i < 4; i++) metadata[`label_${i}`] = labels[i] ?? "";
    for (let i = 0; i < 2; i++) metadata[`assignee_${i}`] = assignees[i] ?? "";
  }
  vectors.push({ id, score, metadata: { ...metadata, ...extra } });
}

const ids = (response: any): string[] => response.results.map((r: any) => r.vector_id);

describe("mode selection (R-1)", () => {
  const repo = "hybrid/mode";

  beforeEach(async () => {
    for (const number of [1, 2]) {
      addDense(repo, `mode-${number}`, { number });
      await addSparse(repo, `mode-${number}`, { number });
    }
    const record: IssueRecord = {
      repo, number: 1, type: "issue", state: "open", title: "Stored title", labels: [], milestone: "",
      assignees: [], bodyHash: "h", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    };
    const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));
    const stored = await store.fetch(new Request("http://store/upsert", { method: "POST", body: JSON.stringify(record) }));
    expect(stored.ok).toBe(true);
  });

  it("searches with dense, sparse and rerank when only a query is given", async () => {
    const response = await search({ repo, query: "needle" });
    expect(response.mode).toBe("search");
    expect(ids(response).sort()).toEqual(["mode-1", "mode-2"]);
    expect(vectorQueries).toBe(1);
    expect(sparseQueries()).toBe(1);
    expect(aiCalls).toEqual([EMBEDDER, RERANKER]);
  });

  it.each([
    ["with a query", { query: "needle" }],
    ["without a query", {}],
  ])("fetches the named rows when vector_ids is given %s", async (_name, args) => {
    const response = await search({ ...args, vector_ids: ["mode-2"] });
    expect(response.mode).toBe("fetch");
    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({ vector_id: "mode-2", content: "needle mode-2" });
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 0, sparse: 0, aiCalls: [] });
  });

  it.each([
    ["omitted", {}],
    ["empty", { query: "" }],
  ])("scans by time without dense, sparse or rerank when the query is %s", async (_name, args) => {
    const response = await search({ ...args, repo, since: "2026-11-01T00:00:00Z", rerank: true });
    expect(response.mode).toBe("scan");
    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({ repo, number: 1, title: "Stored title" });
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 0, sparse: 0, aiCalls: [] });
  });
});

describe("filters before retrieval (R-2)", () => {
  const repo = "hybrid/filters";
  const otherRepo = `${repo}-other`;
  // Each row differs from `open-issue` or `guide` in the field one filter reads.
  const rows: Array<[string, string, Row]> = [
    ["open-issue", repo, { number: 1, milestone: "m1" }],
    ["closed-issue", repo, { number: 2, milestone: "m1", state: "closed" }],
    ["open-pull", repo, { number: 3, milestone: "m1", type: "pull_request" }],
    ["next-milestone", repo, { number: 4, milestone: "m2" }],
    ["other-issue", otherRepo, { number: 1, milestone: "m1" }],
    ["guide", repo, { type: "doc", state: "active", docPath: "docs/guide.md" }],
    ["nested", repo, { type: "doc", state: "active", docPath: "docs/sub/page.md" }],
    // Siblings on both ends of the prefix range: "-" sorts before "/", "_" after it.
    ["sibling", repo, { type: "doc", state: "active", docPath: "docs-old/guide.md" }],
    ["sibling-after", repo, { type: "doc", state: "active", docPath: "docs_new/guide.md" }],
    ["other-guide", otherRepo, { type: "doc", state: "active", docPath: "docs/guide.md" }],
  ];

  beforeEach(async () => {
    for (const [id, rowRepo, row] of rows) {
      addDense(rowRepo, id, row);
      await addSparse(rowRepo, id, row);
    }
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ["repo", {}, ["open-issue", "closed-issue", "open-pull", "next-milestone", "guide", "nested", "sibling", "sibling-after"]],
    ["state open", { state: "open" }, ["open-issue", "open-pull", "next-milestone"]],
    ["state closed", { state: "closed" }, ["closed-issue"]],
    ["type issue", { type: "issue" }, ["open-issue", "closed-issue", "next-milestone"]],
    ["type doc", { type: "doc" }, ["guide", "nested", "sibling", "sibling-after"]],
    ["milestone", { milestone: "m1" }, ["open-issue", "closed-issue", "open-pull"]],
    ["path prefix", { type: "doc", path_prefix: "docs/" }, ["guide", "nested"]],
    ["all issue filters together", { state: "open", type: "issue", milestone: "m1" }, ["open-issue"]],
  ])("restricts the dense and the sparse candidates by %s", async (_name, filter, expected) => {
    const response = await search({ repo, query: "needle", top_k: 50, rerank: false, ...filter });
    expect(ids(response).sort()).toEqual([...expected].sort());
    // Counted before fusion, so a row dropped only later still shows here.
    expect(response.dense_candidates).toBe(expected.length);
    expect(response.sparse_candidates).toBe(expected.length);
    for (const result of response.results) {
      expect(result.dense_rank, `${result.vector_id} on the dense side`).not.toBeNull();
      expect(result.sparse_rank, `${result.vector_id} on the sparse side`).not.toBeNull();
    }
  });
});

describe("filters after fusion (R-4)", () => {
  const repo = "hybrid/post-filters";
  const rows: Array<[string, Row]> = [
    ["neither", { labels: "", assignees: "" }],
    ["bug-only", { labels: "bug", assignees: "alice-bot" }],
    ["ready-only", { labels: "ready", assignees: "bob" }],
    ["lookalike", { labels: "bugfix,ready", assignees: "malice" }],
    ["both-labels", { labels: "bug,ready", assignees: "alice" }],
    // The fifth label and the third assignee have no metadata slot of their own.
    ["many", { labels: "bug,docs,enhancement,promotion,ready", assignees: "bob,carol,alice" }],
  ];

  beforeEach(async () => {
    let number = 0;
    for (const [id, row] of rows) {
      number++;
      addDense(repo, `dense-${id}`, { ...row, number }, 1 - number / 100);
      await addSparse(repo, `sparse-${id}`, { ...row, number: number + 100 });
    }
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ["one label", { labels: ["bug"] }, ["bug-only", "both-labels", "many"]],
    ["every one of several labels", { labels: ["bug", "ready"] }, ["both-labels", "many"]],
    ["assignee", { assignee: "alice" }, ["both-labels", "many"]],
    ["labels and assignee", { labels: ["bug"], assignee: "alice-bot" }, ["bug-only"]],
  ])("keeps only the fused candidates that carry %s", async (_name, filter, kept) => {
    const args = { repo, query: "needle", top_k: 50, rerank: false };
    const all = await search(args);
    expect(all.results).toHaveLength(rows.length * 2);
    const filtered = await search({ ...args, ...filter });

    const expected = kept.flatMap((id) => [`dense-${id}`, `sparse-${id}`]);
    expect(ids(filtered).sort()).toEqual(expected.sort());
    // Applied after fusion: the candidates, and the ranks and scores of what is left, are those of the unfiltered call.
    expect(filtered.dense_candidates).toBe(rows.length);
    expect(filtered.sparse_candidates).toBe(rows.length);
    const position = (r: any) => [r.vector_id, r.score, r.dense_rank, r.sparse_rank];
    expect(filtered.results.map(position)).toEqual(
      all.results.filter((r: any) => expected.includes(r.vector_id)).map(position),
    );
  });
});

describe("time window (R-4, #387)", () => {
  // Each second has a row at its start and one with a fraction, whose "." sorts before "Z".
  const times = ["06:46:49.999", "06:46:50", "06:46:50.364", "06:46:51", "06:46:51.364"];
  const inWindow = ["06:46:50", "06:46:50.364"];
  const at = (time: string) => `2026-12-22T${time}Z`;
  const applied = { since: at("06:46:50.000"), until: at("06:46:51.000") };
  const windows: Array<[string, { since: string; until: string }]> = [
    ["whole seconds", { since: at("06:46:50"), until: at("06:46:51") }],
    ["a UTC offset", { since: "2026-12-22T15:46:50+09:00", until: "2026-12-22T15:46:51+09:00" }],
  ];

  describe("on the fused candidates", () => {
    const repo = "hybrid/window";
    const args = { repo, query: "needle", top_k: 50, rerank: false };

    beforeEach(async () => {
      for (const [i, time] of times.entries()) {
        addDense(repo, `window-dense-${time}`, { number: i + 1, updatedAt: at(time) });
        await addSparse(repo, `window-sparse-${time}`, { number: i + 101, updatedAt: at(time) });
      }
    });

    it.each(windows)("keeps the dense and the sparse rows inside bounds given as %s", async (_name, window) => {
      const response = await search({ ...args, ...window });
      expect(ids(response).sort()).toEqual(
        inWindow.flatMap((time) => [`window-dense-${time}`, `window-sparse-${time}`]).sort(),
      );
      expect(response).toMatchObject(applied);
    });

    it("compares a value that is no date as it is", async () => {
      expect(await search({ ...args, since: "not a date" })).toMatchObject({ count: 0, since: "not a date", until: null });
      expect(await search({ ...args, until: "not a date" })).toMatchObject({ count: 10, since: null, until: "not a date" });
    });
  });

  it.each(windows)("restricts the doc_context=matched candidates in SQL to bounds given as %s", async (_name, window) => {
    const repo = "hybrid/window-matched";
    for (const time of times) {
      await addSparse(repo, `matched-${time}`, { type: "doc", state: "active", docPath: `docs/${time}.md`, updatedAt: at(time) });
    }
    const response = await search({
      repo, query: "needle", type: "doc", doc_context: "matched", fusion: "sparse_only", top_k: 50, rerank: false, ...window,
    });
    expect(ids(response).sort()).toEqual(inWindow.map((time) => `matched-${time}`).sort());
    // Counted before the filters after fusion, so a row only they drop still shows here.
    expect(response.sparse_candidates).toBe(inWindow.length);
    expect(response.doc_context_coverage.total).toBe(inWindow.length);
    expect(response).toMatchObject(applied);
  });
});

describe("time order with a query (R-11, #375)", () => {
  it.each(["updated_desc", "created_desc"])("orders by update time, not score, when sort is %s", async (sort) => {
    const repo = "hybrid/time-order";
    addDense(repo, "order-old", { number: 1, updatedAt: "2026-12-01T00:00:00Z" }, 0.9);
    addDense(repo, "order-new", { number: 2, updatedAt: "2026-12-03T00:00:00Z" }, 0.8);
    addDense(repo, "order-middle", { number: 3, updatedAt: "2026-12-02T00:00:00Z" }, 0.7);
    const args = { repo, query: "needle", rerank: false };
    expect(ids(await search(args))).toEqual(["order-old", "order-new", "order-middle"]);
    expect(ids(await search({ ...args, sort }))).toEqual(["order-new", "order-middle", "order-old"]);
  });
});

describe("fusion switch (R-6)", () => {
  const repo = "hybrid/fusion";

  beforeEach(async () => {
    addDense(repo, "fusion-dense", { number: 1 }, 0.9);
    addDense(repo, "fusion-both", { number: 2 }, 0.8);
    await addSparse(repo, "fusion-both", { number: 2 });
    await addSparse(repo, "fusion-sparse", { number: 3 });
  });

  /** vector_id -> which rankers placed it. */
  const placedBy = (response: any) => Object.fromEntries(response.results.map((r: any) =>
    [r.vector_id, { dense: r.dense_rank !== null, sparse: r.sparse_rank !== null }]));

  it.each([
    ["omitted", {}],
    ["rrf", { fusion: "rrf" }],
  ])("queries both sides and joins them when fusion is %s", async (_name, args) => {
    const response = await search({ repo, query: "needle", rerank: false, ...args });
    expect(response.fusion).toBe("rrf");
    expect(placedBy(response)).toEqual({
      "fusion-dense": { dense: true, sparse: false },
      "fusion-both": { dense: true, sparse: true },
      "fusion-sparse": { dense: false, sparse: true },
    });
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 1, sparse: 1, aiCalls: [EMBEDDER] });
  });

  it("does not query the sparse side under dense_only", async () => {
    const response = await search({ repo, query: "needle", rerank: false, fusion: "dense_only" });
    expect(response.fusion).toBe("dense_only");
    expect(ids(response)).toEqual(["fusion-dense", "fusion-both"]);
    expect(placedBy(response)).toEqual({
      "fusion-dense": { dense: true, sparse: false },
      "fusion-both": { dense: true, sparse: false },
    });
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 1, sparse: 0, aiCalls: [EMBEDDER] });
  });

  it("does not embed the query or query the dense side under sparse_only", async () => {
    const response = await search({ repo, query: "needle", rerank: false, fusion: "sparse_only" });
    expect(response.fusion).toBe("sparse_only");
    expect(placedBy(response)).toEqual({
      "fusion-both": { dense: false, sparse: true },
      "fusion-sparse": { dense: false, sparse: true },
    });
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 0, sparse: 1, aiCalls: [] });
  });
});

describe("number of candidates and results (R-2)", () => {
  const repo = "hybrid/top-k";
  const ROWS = 60;

  beforeEach(async () => {
    for (let number = 1; number <= ROWS; number++) {
      addDense(repo, `count-${number}`, { number }, 1 - number / 100);
      await addSparse(repo, `count-${number}`, { number });
    }
  });

  it.each([
    ["3", { top_k: 3 }, 15, 3],
    ["omitted", {}, 50, 10],
    ["50", { top_k: 50 }, 50, 50],
  ])("fetches top_k x 5 candidates up to 50 from each side when top_k is %s", async (_name, args, candidates, results) => {
    const response = await search({ repo, query: "needle", rerank: false, ...args });
    expect(vectorTopK).toEqual([candidates]);
    expect(response.dense_candidates).toBe(candidates);
    expect(response.sparse_candidates).toBe(candidates);
    expect(response.results).toHaveLength(results);
  });

  it("rejects a top_k above 50", async () => {
    const response = await callSearch({ repo, query: "needle", top_k: 51 });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(/top_k/);
    expect({ vectorQueries, sparse: sparseQueries() }).toEqual({ vectorQueries: 0, sparse: 0 });
  });
});

describe("rerank switch and content supply (rerank R-1, R-3)", () => {
  const repo = "hybrid/rerank";
  // Fusion order is a, b, c: a is placed by both sides, b and c by the dense side only.
  const fusionOrder = ["rerank-a", "rerank-b", "rerank-c"];

  beforeEach(async () => {
    addDense(repo, "rerank-a", { number: 1 }, 0.9);
    addDense(repo, "rerank-b", { number: 2 }, 0.8);
    addDense(repo, "rerank-c", { number: 3 }, 0.7);
    await addSparse(repo, "rerank-a", { number: 1, content: "needle alpha" });
    await addSparse(repo, "rerank-b", { number: 2, content: "bravo" });
    await addSparse(repo, "rerank-c", { number: 3, content: "charlie" });
    // The model prefers the reverse of whatever order it is given.
    rerankScore = (index) => index + 1;
  });

  it.each([
    ["omitted", {}],
    ["true", { rerank: true }],
  ])("scores the candidates and sorts by that score when rerank is %s", async (_name, args) => {
    const response = await search({ repo, query: "needle", ...args });
    expect(response).toMatchObject({ rerank_requested: true, rerank_applied: true });
    expect(rerankedTexts).toEqual([["needle alpha", "bravo", "charlie"]]);
    expect(response.results.map((r: any) => [r.vector_id, r.rerank_score])).toEqual([
      ["rerank-c", 3], ["rerank-b", 2], ["rerank-a", 1],
    ]);
  });

  it("does not call the model and keeps the fusion order when rerank is false", async () => {
    const response = await search({ repo, query: "needle", rerank: false });
    expect(response).toMatchObject({ rerank_requested: false, rerank_applied: false });
    expect(aiCalls).toEqual([EMBEDDER]);
    expect(ids(response)).toEqual(fusionOrder);
    expect(response.results.map((r: any) => r.rerank_score)).toEqual([null, null, null]);
  });

  it("goes on with the content it has when the content backfill fails", async () => {
    await addSparse(repo, "rerank-d", { number: 4, content: "needle delta delta delta" });
    failingSql = "WHERE vector_id IN (";
    const response = await search({ repo, query: "needle" });
    expect(sql.filter((q) => q.includes(failingSql!))).toHaveLength(1);
    expect(response.rerank_applied).toBe(true);
    // Only the rows the sparse side matched have content; the others stay, unscored, after them.
    expect(rerankedTexts).toEqual([["needle alpha", "needle delta delta delta"]]);
    expect(response.results.map((r: any) => [r.vector_id, r.rerank_score])).toEqual([
      ["rerank-d", 2], ["rerank-a", 1], ["rerank-b", null], ["rerank-c", null],
    ]);
  });
});

describe("a lone candidate with content (rerank R-4)", () => {
  it("keeps the fusion order and reports rerank as not applied", async () => {
    const repo = "hybrid/rerank-lone";
    addDense(repo, "lone-a", { number: 1 }, 0.9);
    addDense(repo, "lone-b", { number: 2 }, 0.8);
    addDense(repo, "lone-c", { number: 3 }, 0.7);
    // Only the last candidate has a stored body; the sparse side does not match it.
    await addSparse(repo, "lone-c", { number: 3, content: "charlie" });

    const response = await search({ repo, query: "needle" });
    expect(ids(response)).toEqual(["lone-a", "lone-b", "lone-c"]);
    expect(response).toMatchObject({ rerank_requested: true, rerank_applied: false });
    expect(response.results.map((r: any) => r.rerank_score)).toEqual([null, null, null]);
    expect(aiCalls).toEqual([EMBEDDER]);
  });
});

describe("shape of an aggregated result (entity-aggregation R-4)", () => {
  /** A result without `same_entity` and without `activation`, which every call raises. */
  const ownFields = ({ same_entity: _s, activation: _a, ...rest }: any) => rest;

  it("lists an issue's comments under same_entity and leaves the other fields as they were", async () => {
    const repo = "hybrid/entity-thread";
    addDense(repo, "thread-issue", { number: 7, labels: "bug", milestone: "m1", assignees: "alice" }, 0.9);
    addDense(repo, "thread-comment-1", { number: 7, type: "issue_comment", state: "active", updatedAt: "2026-12-02T00:00:00Z" }, 0.8,
      { comment_id: 71, author: "alice" });
    addDense(repo, "thread-alone", { number: 8 }, 0.7);
    addDense(repo, "thread-comment-2", { number: 7, type: "issue_comment", state: "active", updatedAt: "2026-12-03T00:00:00Z" }, 0.6,
      { comment_id: 72, author: "bob" });

    const response = await search({ repo, query: "needle", rerank: false });
    expect(ids(response)).toEqual(["thread-issue", "thread-alone"]);
    const [issue, alone] = response.results;
    expect(issue.same_entity.count).toBe(3);
    expect(issue.same_entity.others).toHaveLength(2);
    expect(issue.same_entity.others).toMatchObject([
      {
        vector_id: "thread-comment-1", type: "issue_comment", updated_at: "2026-12-02T00:00:00Z", score: 1 / 62,
        url: `https://github.com/${repo}/issues/7#issuecomment-71`,
      },
      {
        vector_id: "thread-comment-2", type: "issue_comment", updated_at: "2026-12-03T00:00:00Z", score: 1 / 64,
        url: `https://github.com/${repo}/issues/7#issuecomment-72`,
      },
    ]);
    expect(alone).not.toHaveProperty("same_entity");

    // The same row at the same rank with nothing to absorb.
    const unfolded = (await search({ repo, query: "needle", rerank: false, type: "issue" })).results[0];
    expect(unfolded).not.toHaveProperty("same_entity");
    expect(unfolded).toMatchObject({ vector_id: "thread-issue", labels: ["bug"], milestone: "m1", assignees: ["alice"] });
    expect(ownFields(issue)).toEqual(ownFields(unfolded));
  });

  it("gives each folded diff its commit SHA", async () => {
    const repo = "hybrid/entity-file";
    const diff = (sha: string) => ({ file_path: "docs/a.md", commit_sha: sha, file_status: "modified", commit_date: "2026-12-01T00:00:00Z" });
    addDense(repo, "file-doc", { type: "doc", state: "active", docPath: "docs/a.md" }, 0.9);
    addDense(repo, "file-diff-1", { type: "diff", state: "active" }, 0.8, diff("1111111aaaa"));
    addDense(repo, "file-diff-2", { type: "diff", state: "active" }, 0.7, diff("2222222bbbb"));

    const response = await search({ repo, query: "needle", rerank: false });
    expect(ids(response)).toEqual(["file-doc"]);
    expect(response.results[0].same_entity.count).toBe(3);
    expect(response.results[0].same_entity.others).toMatchObject([
      { vector_id: "file-diff-1", type: "diff", commit_sha: "1111111aaaa", url: `https://github.com/${repo}/commit/1111111aaaa` },
      { vector_id: "file-diff-2", type: "diff", commit_sha: "2222222bbbb", url: `https://github.com/${repo}/commit/2222222bbbb` },
    ]);
  });
});

describe("precedence and size of vector_ids (content-fetch R-2)", () => {
  const repo = "hybrid/fetch";

  beforeEach(async () => {
    await addSparse(repo, "fetch-old", { number: 1, updatedAt: "2026-11-01T00:00:00Z" });
    await addSparse(repo, "fetch-new", { number: 2, updatedAt: "2026-12-01T00:00:00Z" });
  });

  // Each value would drop both rows, reorder them, or fail outside fetch mode.
  it.each<[string, Record<string, unknown>]>([
    ["query", { query: "absent" }],
    ["sort", { sort: "updated_desc" }],
    ["repo", { repo: "hybrid/elsewhere" }],
    ["type", { type: "release" }],
    ["path_prefix", { type: "doc", path_prefix: "docs/" }],
    ["a path_prefix that is invalid elsewhere", { path_prefix: "docs" }],
    ["state", { state: "closed" }],
    ["labels", { labels: ["bug"] }],
    ["milestone", { milestone: "m1" }],
    ["assignee", { assignee: "alice" }],
    ["since", { since: "2027-01-01T00:00:00Z" }],
    ["until", { until: "2026-01-01T00:00:00Z" }],
    ["top_k", { top_k: 1 }],
  ])("returns the named rows in the order given, ignoring %s", async (_name, args) => {
    const response = await search({ ...args, vector_ids: ["fetch-old", "fetch-new"] });
    expect(response).toMatchObject({ mode: "fetch", count: 2, requested: 2, not_found: [] });
    expect(response.results.map((r: any) => [r.vector_id, r.content])).toEqual([
      ["fetch-old", "needle fetch-old"], ["fetch-new", "needle fetch-new"],
    ]);
  });

  it("accepts 50 ids and rejects 51", async () => {
    const unknown = Array.from({ length: 50 }, (_, i) => `fetch-unknown-${i}`);
    const response = await search({ vector_ids: ["fetch-old", ...unknown.slice(0, 49)] });
    expect(response).toMatchObject({ requested: 50, count: 1 });
    expect(response.not_found).toEqual(unknown.slice(0, 49));

    const rejected = await callSearch({ vector_ids: ["fetch-old", ...unknown] });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toMatch(/vector_ids/);
  });
});

describe("vector_id on results (content-fetch R-6)", () => {
  it("gives every result and folded row the id that fetch mode takes", async () => {
    const repo = "hybrid/handles";
    await addSparse(repo, "handle-issue", { number: 1, content: "needle one" });
    await addSparse(repo, "handle-comment", { number: 1, type: "issue_comment", state: "active", content: "needle two" });
    await addSparse(repo, "handle-release", { type: "release", state: "published", tagName: "v1", content: "needle three" });

    const response = await search({ repo, query: "needle", rerank: false });
    expect(response.results).toHaveLength(2);
    const handles: string[] = response.results.flatMap((r: any) =>
      [r.vector_id, ...(r.same_entity?.others ?? []).map((o: any) => o.vector_id)]);
    expect([...handles].sort()).toEqual(["handle-comment", "handle-issue", "handle-release"]);

    const fetched = await search({ vector_ids: handles });
    expect(fetched.not_found).toEqual([]);
    expect(Object.fromEntries(fetched.results.map((r: any) => [r.vector_id, r.content]))).toEqual({
      "handle-issue": "needle one", "handle-comment": "needle two", "handle-release": "needle three",
    });
  });
});

describe("live bodies with include_content (content-fetch R-7)", () => {
  const repo = "hybrid/live";
  let fetched: string[];
  let authorizations: Map<string, string | null>;
  /** Answers that replace the stand-in's, by URL. */
  let answers: Map<string, () => Response>;

  beforeEach(() => {
    fetched = [];
    authorizations = new Map();
    answers = new Map();
    for (let i = 1; i <= 6; i++) {
      addDense(repo, `live-doc-${i}`, { type: "doc", state: "active", docPath: `docs/${i}.md` }, 1 - i / 100);
      addDense(repo, `live-wiki-${i}`, { type: "wiki_doc", state: "active" }, 1 - i / 100 - 0.001,
        { wiki_path: `Page-${i}`, wiki_extension: i === 2 ? "org" : "md" });
    }
    addDense(repo, "live-issue", { number: 1 }, 0.1);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      fetched.push(url);
      authorizations.set(url, new Headers(init?.headers).get("authorization"));
      const answer = answers.get(url);
      if (answer) return answer();
      if (url.startsWith("https://raw.githubusercontent.com/wiki/")) return new Response(`最新 ${url}`);
      const bytes = new TextEncoder().encode(`最新 ${url}`);
      return Response.json({ encoding: "base64", content: btoa(String.fromCharCode(...bytes)) });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const docUrl = (i: number) => `https://api.github.com/repos/${repo}/contents/docs/${i}.md`;
  const wikiUrl = (i: number) => `https://raw.githubusercontent.com/wiki/${repo}/Page-${i}.${i === 2 ? "org" : "md"}`;

  it("inlines the live body of the top five docs and the top five wiki pages only", async () => {
    const response = await search({ repo, query: "needle", rerank: false, top_k: 50, include_content: true });
    expect(response.results).toHaveLength(13);
    const top = [1, 2, 3, 4, 5];
    const inlined = response.results.filter((r: any) => "content" in r);
    expect(Object.fromEntries(inlined.map((r: any) => [r.vector_id, r.content]))).toEqual(Object.fromEntries(
      top.flatMap((i) => [[`live-doc-${i}`, `最新 ${docUrl(i)}`], [`live-wiki-${i}`, `最新 ${wikiUrl(i)}`]])));
    for (const result of inlined) expect(result.content_source).toBe("github_live");
    expect([...fetched].sort()).toEqual(top.flatMap((i) => [docUrl(i), wikiUrl(i)]).sort());
  });

  it("reads a doc whose path has #, ?, % and a space from its encoded URL", async () => {
    const path = "docs/a b/50%20#1?.md";
    const marked = "hybrid/live-marked";
    addDense(marked, "marked-doc", { type: "doc", state: "active", docPath: path });
    const response = await search({ repo: marked, query: "needle", rerank: false, include_content: true });
    const url = `https://api.github.com/repos/${marked}/contents/docs/a%20b/50%2520%231%3F.md`;
    expect(fetched).toEqual([url]);
    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({ doc_path: path, content: `最新 ${url}` });
  });

  it("reads docs with the Worker's read token and wiki pages with none", async () => {
    await search({ repo, query: "needle", rerank: false, top_k: 50, include_content: true });
    expect(authorizations.get(docUrl(1))).toBe(`Bearer ${bindings.GITHUB_TOKEN}`);
    expect(authorizations.get(wikiUrl(1))).toBeNull();
  });

  it("inlines a scanned doc from its own repository", async () => {
    const scanned = "hybrid/live-scan";
    await runInDurableObject(env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global")), (s: IssueStore) => {
      s.upsertDoc({ repo: scanned, path: "docs/1.md", blobSha: "b", updatedAt: "2026-11-04T00:00:00Z" });
    });
    const url = `https://api.github.com/repos/${scanned}/contents/docs/1.md`;
    const response = await search({ repo: scanned, since: "2026-11-01T00:00:00Z", include_content: true });
    expect(response.results).toMatchObject([{ content: `最新 ${url}`, content_source: "github_live" }]);
    expect(authorizations.get(url)).toBe(`Bearer ${bindings.GITHUB_TOKEN}`);
  });

  it("marks each row it could not read and returns the search", async () => {
    answers.set(docUrl(1), () => Response.json({ message: "answer-text" }, { status: 401 }));
    answers.set(docUrl(2), () => { throw new TypeError("answer-text"); });
    answers.set(docUrl(3), () => Response.json({ encoding: "none", content: "", note: "answer-text" }));
    answers.set(wikiUrl(1), () => new Response("answer-text", { status: 404 }));
    answers.set(wikiUrl(2), () => { throw new TypeError("answer-text"); });

    const response = await search({ repo, query: "needle", rerank: false, top_k: 50, include_content: true });
    expect(response.results).toHaveLength(13);
    const failed = response.results.filter((r: any) => "content_error" in r);
    expect(Object.fromEntries(failed.map((r: any) => [r.vector_id, r.content_error]))).toEqual({
      "live-doc-1": { reason: "github_status", status: 401 },
      "live-doc-2": { reason: "fetch_failed" },
      "live-doc-3": { reason: "fetch_failed" },
      "live-wiki-1": { reason: "github_status", status: 404 },
      "live-wiki-2": { reason: "fetch_failed" },
    });
    for (const row of failed) {
      expect(row).not.toHaveProperty("content");
      expect(row).not.toHaveProperty("content_source");
    }
    expect(response.results.filter((r: any) => "content" in r)).toHaveLength(5);
    expect(JSON.stringify(response)).not.toContain("answer-text");
    expect(JSON.stringify(response)).not.toContain(bindings.GITHUB_TOKEN);
  });

  it("marks docs, and still reads wiki pages, when no token can be obtained", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      Object.assign(bindings, { GITHUB_APP_PRIVATE_KEY: "" });
      const response = await search({ repo, query: "needle", rerank: false, top_k: 50, include_content: true });
      const docs = response.results.filter((r: any) => r.type === "doc");
      expect(docs.filter((r: any) => "content_error" in r).map((r: any) => r.content_error))
        .toEqual(Array.from({ length: 5 }, () => ({ reason: "fetch_failed" })));
      expect(response.results.filter((r: any) => "content" in r).map((r: any) => r.type))
        .toEqual(Array.from({ length: 5 }, () => "wiki_doc"));
      expect(fetched.filter((url) => url.startsWith("https://api.github.com/"))).toEqual([]);
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("reads nothing from GitHub and inlines nothing when it is omitted", async () => {
    const response = await search({ repo, query: "needle", rerank: false, top_k: 50 });
    expect(response.results).toHaveLength(13);
    expect(response.results.filter((r: any) => "content" in r)).toEqual([]);
    expect(fetched).toEqual([]);
  });
});

describe("doc and release links (R-8)", () => {
  it("encodes #, ?, % and a space in a doc's link and leaves doc_path as stored", async () => {
    const repo = "hybrid/doc-link";
    addDense(repo, "link-marked", { type: "doc", state: "active", docPath: "docs/a b/50%20#1?.md" }, 0.9);
    addDense(repo, "link-plain", { type: "doc", state: "active", docPath: "docs/plain.md" }, 0.8);
    const response = await search({ repo, query: "needle", rerank: false });
    expect(response.results.map((r: any) => [r.doc_path, r.url])).toEqual([
      ["docs/a b/50%20#1?.md", `https://github.com/${repo}/blob/HEAD/docs/a%20b/50%2520%231%3F.md`],
      ["docs/plain.md", `https://github.com/${repo}/blob/HEAD/docs/plain.md`],
    ]);
  });

  it("encodes # and % in a release's link, keeping the tag's /", async () => {
    const repo = "hybrid/release-link";
    const release: Row = { type: "release", state: "published" };
    addDense(repo, "release-marked", release, 0.9, { tag_name: "rel/50%#1" });
    addDense(repo, "release-plain", release, 0.8, { tag_name: "v1.0.0" });
    const response = await search({ repo, query: "needle", rerank: false });
    expect(response.results.map((r: any) => [r.tag_name, r.url])).toEqual([
      ["rel/50%#1", `https://github.com/${repo}/releases/tag/rel/50%25%231`],
      ["v1.0.0", `https://github.com/${repo}/releases/tag/v1.0.0`],
    ]);
  });
});

describe("scan rows (activity-scan R-1, content-fetch R-6)", () => {
  const repo = "hybrid/scan";
  const nov = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;
  const oct = (day: number) => `2026-10-${day}T00:00:00Z`;

  // One row per surface, each its own entity. Update order, creation order and the order
  // the surfaces are read in all differ; docs and wiki pages have no creation time of their own.
  beforeEach(() => runInDurableObject(env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global")), (s: IssueStore) => {
    const issue = { repo, state: "open" as const, title: "t", labels: [], milestone: "", assignees: [], bodyHash: "h" };
    const comment = { repo, author: "alice", bodyHash: "h" };
    s.upsertIssue({ ...issue, type: "issue", number: 1, updatedAt: nov(1), createdAt: oct(18) });
    s.upsertIssue({ ...issue, type: "pull_request", number: 2, updatedAt: nov(2), createdAt: oct(20) });
    s.upsertRelease({ repo, tagName: "v1", name: "v1", body: "", prerelease: false, bodyHash: "h", publishedAt: nov(3), createdAt: oct(16) });
    s.upsertDoc({ repo, path: "docs/a.md", blobSha: "b", updatedAt: nov(4) });
    s.upsertWikiDoc({ repo, pageName: "Home", extension: "md", contentHash: "h", updatedAt: nov(5) });
    s.upsertDiff({
      repo, commitSha: "1111111aaaa", filePath: "src/a.ts", fileStatus: "modified", commitDate: nov(6), commitAuthor: "alice",
      blobShaBefore: null, blobShaAfter: null, indexedAt: oct(19),
    });
    s.upsertIssueComment({ ...comment, commentId: 936801, number: 3, updatedAt: nov(7), createdAt: oct(14) });
    s.upsertPRReview({ ...comment, reviewId: 936802, number: 4, state: "APPROVED", updatedAt: nov(8), submittedAt: oct(15) });
    s.upsertPRReviewComment({
      ...comment, commentId: 936803, number: 5, filePath: "src/b.ts", line: 1, commitId: "c", updatedAt: nov(9), createdAt: oct(17),
    });
  }));

  const updatedOrder = ["pr_review_comment", "pr_review", "issue_comment", "diff", "wiki_doc", "doc", "release", "pull_request", "issue"];
  const createdOrder = ["wiki_doc", "doc", "pull_request", "diff", "issue", "pr_review_comment", "release", "pr_review", "issue_comment"];

  it.each([
    ["omitted", {}, "updated_desc", updatedOrder],
    ["updated_desc", { sort: "updated_desc" }, "updated_desc", updatedOrder],
    ["created_desc", { sort: "created_desc" }, "created_desc", createdOrder],
  ])("collects every surface in time order, without vector_id, when sort is %s", async (_name, args, sort, order) => {
    const response = await search({ ...args, repo, since: nov(1), until: nov(10), top_k: 50 });
    expect(response).toMatchObject({ mode: "scan", sort });
    expect(response.results.map((r: any) => r.type)).toEqual(order);
    expect(response.results.filter((r: any) => "vector_id" in r)).toEqual([]);
    expect({ vectorQueries, sparse: sparseQueries(), aiCalls }).toEqual({ vectorQueries: 0, sparse: 0, aiCalls: [] });
  });

  it("returns folded rows and next_cursor in the response, and records the folded rows as sources (#374)", async () => {
    await runInDurableObject(env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global")), (s: IssueStore) => {
      s.upsertIssueComment({ repo, author: "alice", bodyHash: "h", commentId: 937401, number: 1, updatedAt: "2026-11-01T06:00:00Z", createdAt: nov(1) });
    });
    const window = { repo, since: nov(1), until: "2026-11-02T06:00:00Z" };
    const first = await search({ ...window, top_k: 1 });
    expect(first).toMatchObject({ count: 1, truncated: true, next_cursor: expect.any(String) });
    expect(first).not.toHaveProperty("next_until");
    expect(first).not.toHaveProperty("incomplete");
    expect(first.results[0].number).toBe(2);

    const last = await search({ ...window, top_k: 1, cursor: first.next_cursor });
    expect(last).toMatchObject({ count: 1, truncated: false, next_cursor: null });
    expect(last.results[0]).toMatchObject({ type: "issue_comment", comment_id: 937401 });
    expect(last.results[0].same_entity).toMatchObject({ count: 2, others: [{ type: "issue", number: 1, updated_at: nov(1) }] });
    const [other] = last.results[0].same_entity.others;
    expect(other.source_id).toMatch(/^s:/);
    expect(other).not.toHaveProperty("vector_id");
    expect(other).not.toHaveProperty("score");
  });

  it("rejects a cursor it cannot read or cannot apply (#380)", async () => {
    const window = { repo, since: nov(1), until: nov(10), top_k: 1 };
    const { next_cursor: cursor } = await search(window);
    const unreadable = "cursor is not a next_cursor value of a scan response";
    const combined = "cursor cannot be combined with query or vector_ids";
    for (const [args, message] of [
      [{ cursor: "" }, unreadable],
      [{ cursor: nov(2) }, unreadable],
      [{ cursor: cursor.slice(0, -8) }, unreadable],
      [{ cursor, query: "needle" }, combined],
      [{ cursor, vector_ids: ["any"] }, combined],
      [{ cursor, sort: "created_desc" }, "cursor cannot be used with sort=created_desc"],
    ] as const) {
      const response = await callSearch({ ...window, ...args });
      expect([response.isError, response.content[0].text]).toEqual([true, message]);
    }
    // The same cursor is good where it applies, a blank query included.
    for (const args of [{}, { query: " " }, { vector_ids: [] }, { sort: "updated_desc" }]) {
      expect((await search({ ...window, cursor, ...args })).results[0].type).toBe("pr_review");
    }
  });
});
