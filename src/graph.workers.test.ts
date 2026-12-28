import { describe, it, expect, beforeAll } from "vitest";
import { env, applyD1Migrations } from "cloudflare:test";
import { upsertFtsRow, type FtsUpsertRow } from "./fts.js";
import {
  backfillIssueEdges,
  deleteEdgesForVector,
  getDocsByVectorIds,
  graphSeeds,
  indexIssueEdges,
  queryNeighbors,
  upsertEdges,
} from "./graph.js";
import { vectorId, wikiDocVectorId } from "./pipeline/vector-id.js";

/**
 * D1-backed tests for `getDocsByVectorIds` — the batched content source the
 * search path uses to backfill reranker input for dense-only candidates
 * (issue #172). A Japanese query yields zero FTS5 hits, so every candidate is
 * dense-only and carries no inline content; this query is what supplies it.
 *
 * Shared-DB caveat (same as fts.workers.test.ts): isolatedStorage is false, so
 * every vector_id here is globally unique and no test cleans up.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS);
});

function mkRow(
  overrides: Partial<FtsUpsertRow> & Pick<FtsUpsertRow, "vectorId" | "type" | "content" | "repo">,
): FtsUpsertRow {
  return {
    state: "open",
    labels: "",
    milestone: "",
    assignees: "",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("getDocsByVectorIds: reranker content backfill source (#172)", () => {
  it("returns content for a row that no FTS5 query would have matched", async () => {
    // Japanese body: the nat tokenizer (porter + unicode61) does not segment it,
    // so the dense path is the only way this row surfaces — no FtsRow, no inline
    // content, hence the backfill.
    const repo = "t/backfill-ja";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "i:backfill-ja",
        type: "issue",
        repo,
        content: "memoryとDecision StructureをSQLiteベースで実装するかの判断記録",
      }),
    );

    const rows = await getDocsByVectorIds(env.DB_FTS, ["i:backfill-ja"]);
    expect(rows.size).toBe(1);
    expect(String(rows.get("i:backfill-ja")?.content ?? "")).toContain("Decision Structure");
  });

  it("fetches many vector IDs in one batched query (no per-candidate fan-out)", async () => {
    const repo = "t/backfill-batch";
    const ids = ["i:backfill-b1", "i:backfill-b2", "i:backfill-b3"];
    for (const [i, id] of ids.entries()) {
      await upsertFtsRow(
        env.DB_FTS,
        mkRow({ vectorId: id, type: "issue", repo, content: `batched candidate body ${i}` }),
      );
    }

    const rows = await getDocsByVectorIds(env.DB_FTS, ids);
    expect([...rows.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(String(rows.get(id)?.content ?? "").length).toBeGreaterThan(0);
    }
  });

  it("omits unknown vector IDs instead of throwing, so backfill degrades partially", async () => {
    const repo = "t/backfill-miss";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "i:backfill-present", type: "issue", repo, content: "present body" }),
    );

    const rows = await getDocsByVectorIds(env.DB_FTS, ["i:backfill-present", "i:backfill-absent"]);
    expect([...rows.keys()]).toEqual(["i:backfill-present"]);
  });

  it("returns an empty map for an empty id list without issuing a query", async () => {
    expect((await getDocsByVectorIds(env.DB_FTS, [])).size).toBe(0);
  });
});

describe("indexIssueEdges: related-issue edges in doc_edges (#305)", () => {
  const edgeRows = (src: string) =>
    env.DB_FTS.prepare(
      "SELECT dst_vector_id, repo, src_slug, dst_slug, edge_kind FROM doc_edges WHERE src_vector_id = ? ORDER BY dst_slug",
    )
      .bind(src)
      .all<{ dst_vector_id: string; repo: string; src_slug: string; dst_slug: string; edge_kind: string }>()
      .then((r) => r.results ?? []);

  it("writes one typed edge per line and traverses them with the relation as path kind", async () => {
    const repo = "t/issue-edges-write";
    const body = ["## Related Issues", "- similar: #2 — x", "- depends-on: t/other#9 — y"].join("\n");
    expect(await indexIssueEdges(env.DB_FTS, repo, 1, body)).toBe(2);

    const src = await vectorId(repo, 1);
    expect(await edgeRows(src)).toEqual([
      { dst_vector_id: await vectorId(repo, 2), repo, src_slug: `${repo}#1`, dst_slug: `${repo}#2`, edge_kind: "similar" },
      { dst_vector_id: await vectorId("t/other", 9), repo, src_slug: `${repo}#1`, dst_slug: "t/other#9", edge_kind: "depends-on" },
    ]);

    // Undirected: the target reaches the source, and the step carries the relation.
    const neighbors = await queryNeighbors(env.DB_FTS, [await vectorId(repo, 2)], { repo });
    expect(neighbors.map((n) => n.vectorId)).toEqual([src]);
    expect(neighbors[0].path).toEqual([{ repo, src: `${repo}#1`, dst: `${repo}#2`, kind: "similar" }]);
  });

  it("replaces the edges on a body edit and clears them when the section is gone", async () => {
    const repo = "t/issue-edges-edit";
    const src = await vectorId(repo, 1);
    await indexIssueEdges(env.DB_FTS, repo, 1, "## Related Issues\n- similar: #2\n- similar: #3");
    await indexIssueEdges(env.DB_FTS, repo, 1, "## Related Issues\n- supersedes: #3");
    expect((await edgeRows(src)).map((r) => [r.dst_slug, r.edge_kind])).toEqual([[`${repo}#3`, "supersedes"]]);

    expect(await indexIssueEdges(env.DB_FTS, repo, 1, "no section any more")).toBe(0);
    expect(await edgeRows(src)).toEqual([]);
  });

  it("deleteEdgesForVector removes both the item's own edges and the edges pointing at it", async () => {
    const repo = "t/issue-edges-delete";
    await indexIssueEdges(env.DB_FTS, repo, 1, "## Related Issues\n- similar: #2");
    await indexIssueEdges(env.DB_FTS, repo, 2, "## Related Issues\n- depends-on: #3");
    await indexIssueEdges(env.DB_FTS, repo, 4, "## Related Issues\n- similar: #3");

    await deleteEdgesForVector(env.DB_FTS, await vectorId(repo, 2));

    expect(await edgeRows(await vectorId(repo, 1))).toEqual([]);
    expect(await edgeRows(await vectorId(repo, 2))).toEqual([]);
    expect((await edgeRows(await vectorId(repo, 4))).map((r) => r.dst_slug)).toEqual([`${repo}#3`]);
  });

  it("leaves wiki mention edges alone: the two writers never share a source vector ID", async () => {
    const repo = "t/issue-edges-wiki";
    const wsrc = await wikiDocVectorId(repo, "page-a");
    await upsertEdges(env.DB_FTS, wsrc, repo, "page-a", [
      { dstVectorId: await wikiDocVectorId(repo, "page-b"), dstSlug: "page-b", edgeKind: "mention" },
    ]);
    await indexIssueEdges(env.DB_FTS, repo, 1, "## Related Issues\n- similar: #2");
    await indexIssueEdges(env.DB_FTS, repo, 1, "");

    expect((await edgeRows(wsrc)).map((r) => [r.dst_slug, r.edge_kind])).toEqual([["page-b", "mention"]]);
  });
});

describe("backfillIssueEdges: related-issue edges for items indexed before #305 (#307)", () => {
  const edgeRows = (src: string) =>
    env.DB_FTS.prepare("SELECT dst_slug, edge_kind FROM doc_edges WHERE src_vector_id = ? ORDER BY dst_slug")
      .bind(src)
      .all<{ dst_slug: string; edge_kind: string }>()
      .then((r) => (r.results ?? []).map((x) => [x.dst_slug, x.edge_kind]));
  const indexItem = async (
    repo: string,
    number: number,
    content: string,
    type: FtsUpsertRow["type"] = "issue",
  ) =>
    upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: await vectorId(repo, number), type, repo, number, content }),
    );

  it("rebuilds edges from the stored body of issues and PRs, batch by batch", async () => {
    const repo = "t/backfill-issue-edges";
    await indexItem(repo, 1, "Title one\n\n## Related Issues\n- similar: #2 — x");
    await indexItem(repo, 2, "Title two\n\nbody without a section");
    await indexItem(repo, 3, "Title three\n\n## Related Issues\n- depends-on: t/other#9 — y", "pull_request");
    // Not an item: never read, even with a section in its text.
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "ic:backfill-issue-edges", type: "issue_comment", repo, number: 1, content: "## Related Issues\n- similar: #5" }),
    );

    const first = await backfillIssueEdges(env.DB_FTS, repo, { limit: 2, maxChars: 8000 });
    expect(first).toMatchObject({ scanned: 2, processed: 2, edgesWritten: 1, truncatedSkipped: 0 });
    expect(first.nextCursor).not.toBeNull();
    const second = await backfillIssueEdges(env.DB_FTS, repo, { cursor: first.nextCursor!, limit: 2, maxChars: 8000 });
    expect(second).toMatchObject({ scanned: 1, processed: 1, edgesWritten: 1, nextCursor: null });

    expect(await edgeRows(await vectorId(repo, 1))).toEqual([[`${repo}#2`, "similar"]]);
    expect(await edgeRows(await vectorId(repo, 2))).toEqual([]);
    expect(await edgeRows(await vectorId(repo, 3))).toEqual([["t/other#9", "depends-on"]]);
    expect(await edgeRows("ic:backfill-issue-edges")).toEqual([]);

    // Restartable: a second pass over the same bodies yields the same edges.
    await backfillIssueEdges(env.DB_FTS, repo, { limit: 200, maxChars: 8000 });
    expect(await edgeRows(await vectorId(repo, 1))).toEqual([[`${repo}#2`, "similar"]]);
  });

  it("does not read the title line as the body", async () => {
    const repo = "t/backfill-issue-edges-title";
    await indexItem(repo, 1, "## Related Issues #3\n\n- similar: #2");
    // The title is a section heading naming #3; the body starts after it with a bare
    // list line, which is outside any section and therefore only cites #2.
    expect(await backfillIssueEdges(env.DB_FTS, repo, { maxChars: 8000 })).toMatchObject({ processed: 1, edgesWritten: 1 });
    expect(await edgeRows(await vectorId(repo, 1))).toEqual([[`${repo}#2`, "cites"]]);
  });

  it("leaves a truncated item's edges alone instead of rebuilding them from a cut body", async () => {
    const repo = "t/backfill-issue-edges-cut";
    // Live path wrote the edge from the full body; the index only holds the cut text.
    await indexIssueEdges(env.DB_FTS, repo, 1, "long body\n## Related Issues\n- similar: #2");
    await indexItem(repo, 1, "Title\n\n" + "x".repeat(40));

    const r = await backfillIssueEdges(env.DB_FTS, repo, { maxChars: 40 });
    expect(r).toMatchObject({ scanned: 1, processed: 0, truncatedSkipped: 1 });
    expect(await edgeRows(await vectorId(repo, 1))).toEqual([[`${repo}#2`, "similar"]]);
  });

  it("skips a row stored under another vector ID than the item's current one", async () => {
    const repo = "t/backfill-issue-edges-legacy";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "legacy:backfill-1", type: "issue", repo, number: 1, content: "T\n\n## Related Issues\n- similar: #2" }),
    );
    expect(await backfillIssueEdges(env.DB_FTS, repo, { maxChars: 8000 })).toMatchObject({ scanned: 1, processed: 0 });
    expect(await edgeRows(await vectorId(repo, 1))).toEqual([]);
  });
});

describe("graphSeeds: a comment / review result also seeds its issue (#307)", () => {
  it("reaches the issue's related-issue edges when the top result is a comment", async () => {
    const repo = "t/graph-seed-comment";
    await indexIssueEdges(env.DB_FTS, repo, 10, "## Related Issues\n- depends-on: #11 — x");
    const issueVid = await vectorId(repo, 10);

    // Seeding the comment alone reaches nothing: edges are keyed on the issue.
    expect(await queryNeighbors(env.DB_FTS, ["ic:graph-seed-comment"], { repo })).toEqual([]);

    const { seeds, parentNames } = await graphSeeds([
      { vectorId: "ic:graph-seed-comment", type: "issue_comment", repo, number: 10 },
    ]);
    expect(seeds).toEqual(["ic:graph-seed-comment", issueVid]);
    expect(parentNames.get(issueVid)).toBe(`${repo}#10`);

    const neighbors = await queryNeighbors(env.DB_FTS, seeds, { repo });
    // The edge target comes back; the added issue itself is a seed, not a neighbor.
    expect(neighbors.map((n) => n.vectorId)).toEqual([await vectorId(repo, 11)]);
    expect(neighbors[0].fromVectorId).toBe(issueVid);
  });

  it("adds each parent once, names none already in the results, and adds none for non-comment rows", async () => {
    const repo = "t/graph-seed-dedupe";
    const issueVid = await vectorId(repo, 3);
    const { seeds, parentNames } = await graphSeeds([
      { vectorId: issueVid, type: "issue", repo, number: 3 },
      { vectorId: "ic:a", type: "issue_comment", repo, number: 3 },
      { vectorId: "pv:b", type: "pr_review", repo, number: 4 },
      { vectorId: "pc:c", type: "pr_review_comment", repo, number: 4 },
      { vectorId: "w:d", type: "wiki_doc", repo, number: 0 },
      { vectorId: "d:e", type: "doc", repo, number: 0 },
    ]);
    const prVid = await vectorId(repo, 4);
    expect(seeds).toEqual([issueVid, "ic:a", "pv:b", "pc:c", "w:d", "d:e", prVid]);
    expect([...parentNames]).toEqual([[prVid, `${repo}#4`]]);
  });
});
