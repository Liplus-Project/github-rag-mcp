/**
 * Search requirements that need the whole `search` call to show (issue #358): which
 * mode a call runs in, the filters applied on each side, the filters applied after
 * fusion, and which ranker `fusion` leaves out.
 *
 * D1 and the IssueStore are real. Vectorize has no local emulation, so it is replaced
 * by one that holds rows and applies the metadata filter it is given.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyD1Migrations, env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteClient } from "../mcp-server/server/remote-client.js";
import { upsertFtsRow, type FtsUpsertRow } from "./fts.js";
import { createRagMcpServer } from "./mcp.js";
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
let aiCalls: string[];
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
  aiCalls = [];
  sql = [];
  bindings = {
    ...env,
    DOC_SPARSE_CONTEXT_ENABLED: "false",
    AI: {
      run: async (model: string, input: { contexts?: unknown[] }) => {
        aiCalls.push(model);
        return model === RERANKER
          ? { response: input.contexts!.map((_, id) => ({ id, score: 1 / (id + 1) })) }
          : { data: [[0.1]] };
      },
    },
    VECTORIZE: {
      query: async (_embedding: number[], options: { topK: number; filter?: Record<string, Record<string, string>> }) => {
        vectorQueries++;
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
        return env.DB_FTS.prepare(query);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements),
    },
  } as unknown as Env;
});

/** Call `search` over the MCP wire, the way the bridge does. */
async function search(args: Record<string, unknown>): Promise<any> {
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
    const response = (await remote.callTool("search", args)) as any;
    expect(response.isError ?? false, response.content[0].text).toBe(false);
    return JSON.parse(response.content[0].text);
  } finally {
    await remote.reset();
  }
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
function addDense(repo: string, id: string, row: Row, score = 0.5): void {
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
  vectors.push({ id, score, metadata });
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
