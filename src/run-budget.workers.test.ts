import { describe, it, expect, beforeAll } from "vitest";
import { env, applyD1Migrations } from "cloudflare:test";
import type { Env } from "./types.js";
import { indexIssueEdges } from "./graph.js";
import { deleteFtsRow, upsertFtsRow } from "./fts.js";
import { vectorId } from "./pipeline/vector-id.js";
import { RunBudget } from "./run-budget.js";

// The counting wrappers against the real D1 and Durable Object bindings.
beforeAll(async () => {
  await applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS);
});

describe("RunBudget metering on workerd bindings", () => {
  it("passes D1 queries and batches through, counting each once", async () => {
    const budget = new RunBudget();
    const db = budget.meter({ DB_FTS: env.DB_FTS } as unknown as Env).DB_FTS;
    const repo = "t/run-budget";
    const vid = await vectorId(repo, 1);

    await upsertFtsRow(db, {
      vectorId: vid,
      repo,
      type: "issue",
      state: "open",
      labels: "",
      milestone: "",
      assignees: "",
      updatedAt: "2026-01-01T00:00:00Z",
      number: 1,
      content: "metered row",
    });
    const read = db.prepare("SELECT content FROM search_docs WHERE vector_id = ?").bind(vid);
    expect((await read.all<{ content: string }>()).results).toEqual([{ content: "metered row" }]);
    expect(await read.first<string>("content")).toBe("metered row");
    expect(budget.spent.d1).toBe(3);

    // Two statements in one batch: the edge delete and one insert.
    await indexIssueEdges(db, repo, 1, "## Related Issues\n\n- similar: #2 — x\n");
    expect(budget.spent.d1).toBe(4);
    const edges = await env.DB_FTS.prepare("SELECT count(*) AS n FROM doc_edges WHERE src_vector_id = ?")
      .bind(vid)
      .first<number>("n");
    expect(edges).toBe(1);

    await deleteFtsRow(db, vid);
    expect(budget.spent).toEqual({ external: 0, internal: 5, d1: 5 });
  });

  it("passes Durable Object requests through, counting each once", async () => {
    const budget = new RunBudget();
    const stub = budget.meterStore(env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("run-budget")));
    const response = await stub.fetch(new Request("http://store/watermark?repo=t%2Frun-budget"));
    expect(response.status).toBe(404);
    expect(budget.spent).toEqual({ external: 0, internal: 1, d1: 0 });
  });
});
