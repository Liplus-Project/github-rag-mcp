import { describe, it, expect, beforeAll } from "vitest";
import { env, applyD1Migrations } from "cloudflare:test";
import {
  upsertFtsRow,
  queryFts,
  repoHasIndexedRows,
  docPathPrefixHasIndexedRows,
  deleteFtsRow,
  backfillNatSegments,
  tokenizerKindForType,
  type FtsUpsertRow,
} from "./fts.js";

// One shared local D1 (isolatedStorage:false — per-test snapshotting corrupts FTS5
// external-content shadow tables). Tests therefore share a DB and do NOT clean up:
//   - every vector_id is globally unique, so no cross-test ON CONFLICT UPDATE fires
//     (a stray cross-test update on the FTS5 external-content table is what corrupts
//     the vtab — SQLITE_CORRUPT_VTAB);
//   - every query is scoped with the `repo` filter so accumulated rows from other
//     tests are excluded by the SQL WHERE clause.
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

/**
 * Insert a row the way the code did before migration 0006 — no `content_fts` column.
 * Used only by the v1-corruption test, which has to build its pre-repair state on a
 * database where 0006 has not been applied yet.
 */
async function insertLegacyRow(
  db: D1Database,
  row: Pick<FtsUpsertRow, "vectorId" | "repo" | "type" | "content">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO search_docs (
         vector_id, repo, type, state, labels, milestone, assignees, updated_at,
         number, tag_name, doc_path, commit_sha, file_path, file_status,
         commit_date, commit_author, tokenizer_kind, content, indexed_at
       ) VALUES (?, ?, ?, 'open', '', '', '', '2026-01-01T00:00:00Z',
                 0, '', '', '', '', '', '', '', ?, ?, '2026-01-01T00:00:00Z')
       ON CONFLICT (vector_id) DO UPDATE SET content = excluded.content`,
    )
    .bind(
      row.vectorId,
      row.repo,
      row.type,
      tokenizerKindForType(row.type),
      row.content,
    )
    .run();
}

describe("fts D1: upsert + query (natural-language / porter)", () => {
  it("indexes a nat row and matches it by word", async () => {
    const repo = "t/nat-match";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "i:nat-match", type: "issue", repo, content: "authentication failure in the login handler" }),
    );
    const hits = await queryFts(env.DB_FTS, "authentication", 10, { repo });
    expect(hits.map((h) => h.vectorId)).toEqual(["i:nat-match"]);
    expect(hits[0].repo).toBe(repo);
    expect(hits[0].type).toBe("issue");
  });

  it("does not match unrelated queries", async () => {
    const repo = "t/nat-nomatch";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "i:nat-nomatch", type: "issue", repo, content: "authentication failure in the login handler" }),
    );
    expect(await queryFts(env.DB_FTS, "kubernetes", 10, { repo })).toEqual([]);
  });
});

describe("fts D1: diff rows via trigram (the #135 surface)", () => {
  it("indexes a diff row (code tokenizer) and matches an identifier substring", async () => {
    const repo = "t/diff-match";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "c:diff-match",
        type: "diff",
        repo,
        commitSha: "abc123",
        filePath: "src/auth.ts",
        content: "export function handleLoginCallback(req) { return verify(req); }",
      }),
    );
    const hits = await queryFts(env.DB_FTS, "handleLogin", 10, { repo });
    expect(hits.map((h) => h.vectorId)).toContain("c:diff-match");
  });

  it("re-upserting the same vector_id re-syncs the FTS mirror (ON CONFLICT + update trigger)", async () => {
    // The exact regression class behind #135: repeated upsert of a diff row must
    // re-sync the FTS5 mirror, not leave stale content searchable or duplicate rows.
    const repo = "t/diff-dup";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "c:diff-dup", type: "diff", repo, content: "alpha bravo charlie" }));
    expect((await queryFts(env.DB_FTS, "bravo", 10, { repo })).map((h) => h.vectorId)).toContain("c:diff-dup");

    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "c:diff-dup", type: "diff", repo, content: "delta echo foxtrot" }));
    expect(await queryFts(env.DB_FTS, "bravo", 10, { repo })).toEqual([]); // stale content gone
    expect((await queryFts(env.DB_FTS, "echo", 10, { repo })).map((h) => h.vectorId)).toContain("c:diff-dup"); // new found

    const row = await env.DB_FTS.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE vector_id = ?")
      .bind("c:diff-dup")
      .first<{ n: number }>();
    expect(row?.n).toBe(1); // upsert, not duplicate insert
  });
});

describe("fts D1: deleteFtsRow", () => {
  it("removes the row and its FTS mirror (no orphan hit)", async () => {
    const repo = "t/del";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "i:del", type: "issue", repo, content: "deletable indexing entry" }));
    expect((await queryFts(env.DB_FTS, "deletable", 10, { repo })).length).toBe(1);

    await deleteFtsRow(env.DB_FTS, "i:del");
    expect(await queryFts(env.DB_FTS, "deletable", 10, { repo })).toEqual([]);
  });
});

describe("fts D1: tokenizer isolation", () => {
  it("keeps the opposite tokenizer healthy across updates and deletes", async () => {
    const repo = "t/tokenizer-isolation";
    const natId = "i:tokenizer-isolation";
    const codeId = "c:tokenizer-isolation";

    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: natId, type: "issue", repo, content: "persistent natural-language sentinel" }),
    );
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: codeId, type: "diff", repo, content: "persistentCodeSentinel" }),
    );

    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: natId, type: "issue", repo, content: "updated natural-language sentinel" }),
    );
    await deleteFtsRow(env.DB_FTS, natId);
    expect((await queryFts(env.DB_FTS, "CodeSentinel", 10, { repo })).map((h) => h.vectorId))
      .toContain(codeId);

    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: codeId, type: "diff", repo, content: "updatedCodeSentinel" }),
    );
    await deleteFtsRow(env.DB_FTS, codeId);
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: `${natId}-survivor`, type: "issue", repo, content: "healthy natural tokenizer" }),
    );
    expect((await queryFts(env.DB_FTS, "healthy", 10, { repo })).map((h) => h.vectorId))
      .toContain(`${natId}-survivor`);
  });
});

describe("fts D1: v1 corruption recovery migration", () => {
  it("backfills healthy current-generation indexes without reading the corrupt v1 indexes", async () => {
    const baseMigration = env.TEST_MIGRATIONS.find((m) => m.name === "0001_fts5_init.sql");
    const repairMigration = env.TEST_MIGRATIONS.find(
      (m) => m.name === "0005_fts5_tokenizer_isolation.sql",
    );
    const segmentMigration = env.TEST_MIGRATIONS.find(
      (m) => m.name === "0006_fts5_segmented_nat_index.sql",
    );
    expect(baseMigration).toBeDefined();
    expect(repairMigration).toBeDefined();
    expect(segmentMigration).toBeDefined();

    await applyD1Migrations(env.DB_FTS_MIGRATION, [baseMigration!]);

    const repo = "t/v1-recovery";
    const natId = "i:v1-recovery";
    const codeId = "c:v1-recovery";
    // Pre-0006 shape: `content_fts` does not exist on this database yet.
    await insertLegacyRow(env.DB_FTS_MIGRATION, {
      vectorId: codeId,
      type: "diff",
      repo,
      content: "persistentCodeSentinel",
    });
    await insertLegacyRow(env.DB_FTS_MIGRATION, {
      vectorId: natId,
      type: "issue",
      repo,
      content: "original natural sentinel",
    });

    // The v1 UPDATE trigger sends a delete command to code_fts even though this
    // nat row was never indexed there. D1 rejects the write as a corrupt-vtab
    // operation; sparse mirroring can therefore never reconcile this row.
    await expect(
      insertLegacyRow(env.DB_FTS_MIGRATION, {
        vectorId: natId,
        type: "issue",
        repo,
        content: "updated natural sentinel",
      }),
    ).rejects.toThrow(/SQLITE_CORRUPT_VTAB/);

    await applyD1Migrations(env.DB_FTS_MIGRATION, [repairMigration!, segmentMigration!, env.TEST_MIGRATIONS.find(m => m.name === "0008_source_event_identity.sql")!]);

    await env.DB_FTS_MIGRATION
      .prepare(
        "INSERT INTO search_docs_nat_fts_v3(search_docs_nat_fts_v3, rank) VALUES('integrity-check', 1)",
      )
      .run();
    await env.DB_FTS_MIGRATION
      .prepare(
        "INSERT INTO search_docs_code_fts_v2(search_docs_code_fts_v2, rank) VALUES('integrity-check', 1)",
      )
      .run();

    expect(
      (await queryFts(env.DB_FTS_MIGRATION, "CodeSentinel", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain(codeId);
    expect(
      (await queryFts(env.DB_FTS_MIGRATION, "original", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain(natId);

    await upsertFtsRow(
      env.DB_FTS_MIGRATION,
      mkRow({ vectorId: natId, type: "issue", repo, content: "updated natural sentinel" }),
    );
    expect(
      (await queryFts(env.DB_FTS_MIGRATION, "updated", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain(natId);

    await deleteFtsRow(env.DB_FTS_MIGRATION, natId);
    expect(
      (await queryFts(env.DB_FTS_MIGRATION, "CodeSentinel", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain(codeId);
  });
});

describe("fts D1: Japanese natural-language queries (#180 fact 1)", () => {
  const JA_DOC =
    "判断の記録は状態形式で書く。supersede / depend / conflict のエッジを宣言する。";

  it("returns sparse candidates for the #180 reproduction phrase", async () => {
    const repo = "t/ja-phrase";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-phrase", type: "wiki_doc", repo, content: JA_DOC }),
    );
    const hits = await queryFts(env.DB_FTS, "判断の記録は状態形式で書く", 10, { repo });
    expect(hits.map((h) => h.vectorId)).toContain("d:ja-phrase");
  });

  it("tolerates punctuation in the query (token-less phrases)", async () => {
    // Segmentation emits punctuation as its own segment, so the MATCH string ends up
    // containing phrases that tokenize to nothing under unicode61. FTS5 must ignore
    // them rather than error out or drop the whole match.
    const repo = "t/ja-punct";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-punct", type: "wiki_doc", repo, content: JA_DOC }),
    );
    expect(
      (await queryFts(env.DB_FTS, "判断の記録は状態形式で書く。", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain("d:ja-punct");
    expect(await queryFts(env.DB_FTS, "。", 10, { repo })).toEqual([]);
  });

  it("still matches a single Japanese word", async () => {
    const repo = "t/ja-word";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-word", type: "wiki_doc", repo, content: JA_DOC }),
    );
    expect((await queryFts(env.DB_FTS, "判断", 10, { repo })).map((h) => h.vectorId))
      .toContain("d:ja-word");
  });

  it("does not match a Japanese phrase that shares no token", async () => {
    const repo = "t/ja-nomatch";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-nomatch", type: "wiki_doc", repo, content: JA_DOC }),
    );
    expect(await queryFts(env.DB_FTS, "気象衛星", 10, { repo })).toEqual([]);
  });

  it("ranks a real match above a document sharing only a particle (#186 relaxed tier)", async () => {
    // Before #186 an unrelated phrase returned nothing at all, because every token had
    // to match. The relaxed tier trades that for recall: `気象衛星の打ち上げ` now also
    // weak-matches JA_DOC through the shared `の`. The guard is therefore rank, not set
    // membership — BM25's IDF keeps the function-word-only hit underneath a real one.
    const repo = "t/ja-weak-match";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-weak-other", type: "wiki_doc", repo, content: JA_DOC }),
    );
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-weak-real", type: "wiki_doc", repo, content: "気象衛星の打ち上げ計画を記録する" }),
    );
    const ids = (await queryFts(env.DB_FTS, "気象衛星の打ち上げ", 10, { repo })).map((h) => h.vectorId);
    expect(ids[0]).toBe("d:ja-weak-real");
    if (ids.includes("d:ja-weak-other")) {
      expect(ids.indexOf("d:ja-weak-real")).toBeLessThan(ids.indexOf("d:ja-weak-other"));
    }
  });

  it("returns the RAW content, not the segmented form (reranker input)", async () => {
    const repo = "t/ja-raw-content";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "d:ja-raw", type: "wiki_doc", repo, content: JA_DOC }),
    );
    const hits = await queryFts(env.DB_FTS, "判断", 10, { repo });
    expect(hits[0].content).toBe(JA_DOC);
  });

  it("matches an English term inside a mixed-language document", async () => {
    // The doc is segmented (it contains Japanese) but the query is not, so this
    // pins the asymmetric case: ASCII words must survive segmentation whole.
    const repo = "t/ja-mixed";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "d:ja-mixed",
        type: "wiki_doc",
        repo,
        content: "この issue は reranker の precision について記述する",
      }),
    );
    expect((await queryFts(env.DB_FTS, "reranker", 10, { repo })).map((h) => h.vectorId))
      .toContain("d:ja-mixed");
    expect(
      (await queryFts(env.DB_FTS, "reranker の precision", 10, { repo })).map((h) => h.vectorId),
    ).toContain("d:ja-mixed");
  });

  it("keeps English phrase matching intact (no regression)", async () => {
    const repo = "t/en-phrase";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "d:en-phrase",
        type: "wiki_doc",
        repo,
        content: "decision structure write skill: the writer-side surface of judgment learning",
      }),
    );
    expect(
      (await queryFts(env.DB_FTS, "decision structure write skill", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain("d:en-phrase");
  });

  it("survives index -> update -> delete without corrupting the nat index", async () => {
    // The isolation guarantee of migration 0005, re-asserted for the v3 generation:
    // the delete command must replay the exact segmented text that was indexed.
    const repo = "t/ja-lifecycle";
    const id = "d:ja-lifecycle";
    const survivor = "d:ja-lifecycle-survivor";

    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: id, type: "wiki_doc", repo, content: JA_DOC }));
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: survivor, type: "wiki_doc", repo, content: "観測の記録は別の面にある" }),
    );

    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: id, type: "wiki_doc", repo, content: "判断の記録は破棄された" }),
    );
    expect(await queryFts(env.DB_FTS, "状態形式", 10, { repo })).toEqual([]); // stale gone
    expect((await queryFts(env.DB_FTS, "破棄", 10, { repo })).map((h) => h.vectorId)).toContain(id);

    await deleteFtsRow(env.DB_FTS, id);
    expect(await queryFts(env.DB_FTS, "破棄", 10, { repo })).toEqual([]);
    expect((await queryFts(env.DB_FTS, "観測", 10, { repo })).map((h) => h.vectorId))
      .toContain(survivor);

    await env.DB_FTS
      .prepare(
        "INSERT INTO search_docs_nat_fts_v3(search_docs_nat_fts_v3, rank) VALUES('integrity-check', 1)",
      )
      .run();
  });
});

describe("fts D1: query length sweep (#186)", () => {
  // The production measurement behind #186: with an AND-joined MATCH the hit count
  // decayed with query length until it hit zero (3 tokens -> 3, ~12 -> 2, ~17 -> 0).
  // These tests pin the whole band, in both languages, against the same document.

  const JA_TARGET =
    "brake 2 は L1 Model Layer の root criteria evaluator を必須にする。evaluator の verdict PASS は human approval を代替し、DEVIATION は merge を止める。";
  const EN_TARGET =
    "the root criteria evaluator returns PASS when the change stays inside the model layer, and DEVIATION blocks the merge";
  // Shares no token with either target — the guard that a relaxed OR never degenerates
  // into "match everything" (a phrase that tokenizes to nothing must contribute nothing).
  const DISJOINT = "kubernetes ingress controller の再起動手順";

  it("keeps sparse hits at short / medium / long Japanese query lengths", async () => {
    const repo = "t/qlen-ja";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:qlen-ja", type: "wiki_doc", repo, content: JA_TARGET }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:qlen-ja-off", type: "wiki_doc", repo, content: DISJOINT }));

    // The three queries measured on production, verbatim.
    const short = "root criteria evaluator";                                                   // 3 tokens
    const medium = "brake 2 L1 root criteria evaluator PASS が human approval を代替する";      // ~12 tokens
    const long = "brake 2 は L1 root criteria evaluator の PASS を human approval の代替とする判断"; // ~17 tokens

    for (const q of [short, medium, long]) {
      const ids = (await queryFts(env.DB_FTS, q, 10, { repo })).map((h) => h.vectorId);
      expect(ids, `query: ${q}`).toContain("d:qlen-ja");
      expect(ids[0], `query: ${q}`).toBe("d:qlen-ja");
    }
  });

  it("keeps sparse hits at short / medium / long English query lengths", async () => {
    // Same cliff without any Japanese involved: the cause is the AND join, not the
    // segmenter. Japanese only reaches the cliff sooner (particles become tokens).
    const repo = "t/qlen-en";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:qlen-en", type: "wiki_doc", repo, content: EN_TARGET }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:qlen-en-off", type: "wiki_doc", repo, content: DISJOINT }));

    const short = "root criteria evaluator";                                                          // 3 tokens
    const medium = "root criteria evaluator returns PASS when the change stays inside";               // 10 tokens
    const long =
      "why does the root criteria evaluator return PASS instead of asking a human reviewer for approval"; // 17 tokens

    for (const q of [short, medium, long]) {
      const ids = (await queryFts(env.DB_FTS, q, 10, { repo })).map((h) => h.vectorId);
      expect(ids, `query: ${q}`).toContain("d:qlen-en");
      expect(ids[0], `query: ${q}`).toBe("d:qlen-en");
    }
  });

  it("still returns nothing when the query shares no token at any length", async () => {
    // Guards the relaxed arm against becoming a match-all, including the punctuation
    // case where a segment tokenizes to nothing under unicode61.
    const repo = "t/qlen-disjoint";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:qlen-disjoint", type: "wiki_doc", repo, content: EN_TARGET }));
    expect(await queryFts(env.DB_FTS, "kubernetes ingress controller", 10, { repo })).toEqual([]);
    expect(await queryFts(env.DB_FTS, "kubernetes ingress controller の再起動手順を記録する。", 10, { repo })).toEqual([]);
  });

  it("keeps the strict (all-token) hit ahead of partial matches on a short query", async () => {
    // Acceptance condition of #186: adding the relaxed tier must not cost short-query
    // precision. The strict tier keeps its ranks; relaxed hits can only append below.
    const repo = "t/qlen-precision";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:prec-all", type: "wiki_doc", repo, content: "alpha bravo charlie delta" }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:prec-one", type: "wiki_doc", repo, content: "alpha epsilon foxtrot" }));

    const ids = (await queryFts(env.DB_FTS, "alpha bravo charlie", 10, { repo })).map((h) => h.vectorId);
    expect(ids[0]).toBe("d:prec-all");
    if (ids.includes("d:prec-one")) {
      expect(ids.indexOf("d:prec-all")).toBeLessThan(ids.indexOf("d:prec-one"));
    }
  });

  it("deduplicates across tiers and still respects topK", async () => {
    // A document matched by both nat tiers must occupy one slot, not two.
    const repo = "t/qlen-dedup";
    for (let i = 0; i < 4; i++) {
      await upsertFtsRow(
        env.DB_FTS,
        mkRow({ vectorId: `d:qlen-dedup-${i}`, type: "wiki_doc", repo, content: `shared marker token variant ${i}` }),
      );
    }
    const hits = await queryFts(env.DB_FTS, "shared marker token", 2, { repo });
    expect(hits.length).toBe(2);
    expect(new Set(hits.map((h) => h.vectorId)).size).toBe(2);
  });
});

describe("fts D1: backfillNatSegments", () => {
  it("re-segments migration-seeded rows in batches, resumably and idempotently", async () => {
    const repo = "t/backfill";
    const contents = [
      "判断の記録は状態形式で書く",
      "観測は昇格の前段にすぎない",
      "plain english row stays untouched",
    ];
    for (let i = 0; i < contents.length; i++) {
      await upsertFtsRow(
        env.DB_FTS,
        mkRow({ vectorId: `d:backfill-${i}`, type: "wiki_doc", repo, content: contents[i] }),
      );
    }

    // Reproduce the state migration 0006 leaves behind: content_fts is a verbatim
    // copy of the raw content, so Japanese is still one un-splittable token.
    await env.DB_FTS
      .prepare("UPDATE search_docs SET content_fts = content WHERE repo = ?")
      .bind(repo)
      .run();
    expect(await queryFts(env.DB_FTS, "判断の記録は状態形式で書く", 10, { repo })).toEqual([]);

    // Batch size 1 so the cursor has to advance several times.
    let cursor = 0;
    let rounds = 0;
    let updated = 0;
    for (;;) {
      const r = await backfillNatSegments(env.DB_FTS, { limit: 1, cursor, repo });
      rounds++;
      updated += r.updated;
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
      expect(rounds).toBeLessThan(10); // cursor must advance, never spin
    }
    expect(rounds).toBeGreaterThan(1);
    expect(updated).toBe(2); // the two Japanese rows; the English row is already correct

    expect(
      (await queryFts(env.DB_FTS, "判断の記録は状態形式で書く", 10, { repo }))
        .map((h) => h.vectorId),
    ).toContain("d:backfill-0");
    expect((await queryFts(env.DB_FTS, "english", 10, { repo })).map((h) => h.vectorId))
      .toContain("d:backfill-2");

    // Re-running from scratch (the interrupted-and-restarted case) writes nothing.
    const rerun = await backfillNatSegments(env.DB_FTS, { limit: 100, cursor: 0, repo });
    expect(rerun.scanned).toBe(3);
    expect(rerun.updated).toBe(0);
    expect(rerun.nextCursor).toBeNull();

    // Deleting after a backfill must still replay the exact indexed text.
    await deleteFtsRow(env.DB_FTS, "d:backfill-0");
    await env.DB_FTS
      .prepare(
        "INSERT INTO search_docs_nat_fts_v3(search_docs_nat_fts_v3, rank) VALUES('integrity-check', 1)",
      )
      .run();
  });

  it("reports an exhausted scan on an empty range", async () => {
    const r = await backfillNatSegments(env.DB_FTS, { limit: 10, repo: "t/backfill-absent" });
    expect(r).toEqual({ scanned: 0, updated: 0, nextCursor: null });
  });
});

describe("fts D1: structured filters", () => {
  it("filters by repo", async () => {
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "i:repo-a", type: "issue", repo: "t/repo-alpha", content: "shared keyword token" }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "i:repo-b", type: "issue", repo: "t/repo-bravo", content: "shared keyword token" }));
    const hits = await queryFts(env.DB_FTS, "keyword", 10, { repo: "t/repo-alpha" });
    expect(hits.map((h) => h.vectorId)).toEqual(["i:repo-a"]);
  });

  it("filters by type within a repo", async () => {
    const repo = "t/type-filter";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "i:type-iss", type: "issue", repo, content: "common search term alpha" }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "r:type-rel", type: "release", repo, content: "common search term alpha" }));
    const hits = await queryFts(env.DB_FTS, "common", 10, { repo, type: "release" });
    expect(hits.map((h) => h.vectorId)).toEqual(["r:type-rel"]);
  });

  // gh#181: wiki pages are a returned type, so they must also be a selectable
  // filter value — repo docs and wiki pages co-exist as separate surfaces and a
  // wiki-only sweep is the only way to observe the wiki index directly.
  it("narrows to wiki_doc without changing the unfiltered set", async () => {
    const repo = "t/wiki-type-filter";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "d:wt-doc", type: "doc", repo, content: "shared surface marker" }));
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "w:wt-wiki", type: "wiki_doc", repo, content: "shared surface marker" }));

    const wikiOnly = await queryFts(env.DB_FTS, "marker", 10, { repo, type: "wiki_doc" });
    expect(wikiOnly.map((h) => h.vectorId)).toEqual(["w:wt-wiki"]);
    expect(wikiOnly.every((h) => h.type === "wiki_doc")).toBe(true);

    // No type filter = both surfaces, exactly as before the filter value existed.
    const unfiltered = await queryFts(env.DB_FTS, "marker", 10, { repo });
    expect(unfiltered.map((h) => h.vectorId).sort()).toEqual(["d:wt-doc", "w:wt-wiki"]);
  });

  it("pre-filters doc candidates by repository-relative path prefix", async () => {
    const repo = "t/doc-path-prefix";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "d:path-in",
        type: "doc",
        repo,
        docPath: "benchmarks/parity-v4/inside.md",
        content: "shared parity marker",
      }),
    );
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "d:path-out",
        type: "doc",
        repo,
        docPath: "docs/outside.md",
        content: "shared parity marker",
      }),
    );

    const hits = await queryFts(env.DB_FTS, "marker", 10, {
      repo,
      type: "doc",
      pathPrefix: "benchmarks/parity-v4/",
    });
    expect(hits.map((h) => h.vectorId)).toEqual(["d:path-in"]);
  });
});

// Issue #219: an unmatched `repo` filter and a genuine zero-hit search produce
// the same empty candidate set, so the response cannot be told apart by the
// caller. `repoHasIndexedRows` is the probe that separates them — it is what
// makes `filters_unmatched` in the search response answerable.
describe("fts D1: repoHasIndexedRows (filters_unmatched probe)", () => {
  it("separates an unmatched repo filter from a genuine zero-hit search", async () => {
    const repo = "t/repo-probe";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "i:repo-probe", type: "issue", repo, content: "indexed probe subject" }),
    );

    // Both queries return zero hits — indistinguishable on the hit set alone.
    const wrongSlug = await queryFts(env.DB_FTS, "indexed", 10, { repo: "repo-probe" });
    const noSuchTerm = await queryFts(env.DB_FTS, "unrelatedtermnowhere", 10, { repo });
    expect(wrongSlug).toEqual([]);
    expect(noSuchTerm).toEqual([]);

    // The probe is what tells them apart: the bare name selects no population,
    // the full slug selects one that simply held no match for the query.
    expect(await repoHasIndexedRows(env.DB_FTS, "repo-probe")).toBe(false);
    expect(await repoHasIndexedRows(env.DB_FTS, repo)).toBe(true);
  });

  it("matches the full slug exactly (no prefix or suffix match)", async () => {
    const repo = "t/repo-exact";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({ vectorId: "i:repo-exact", type: "issue", repo, content: "exact match subject" }),
    );
    expect(await repoHasIndexedRows(env.DB_FTS, "t/repo-exac")).toBe(false);
    expect(await repoHasIndexedRows(env.DB_FTS, "t/repo-exact-extra")).toBe(false);
    expect(await repoHasIndexedRows(env.DB_FTS, "t/repo-exact")).toBe(true);
  });
});

describe("fts D1: docPathPrefixHasIndexedRows", () => {
  it("checks the prefix inside the selected repository", async () => {
    const repo = "t/path-probe";
    await upsertFtsRow(
      env.DB_FTS,
      mkRow({
        vectorId: "d:path-probe",
        type: "doc",
        repo,
        docPath: "benchmarks/parity-v4/one.md",
        content: "probe body",
      }),
    );

    expect(
      await docPathPrefixHasIndexedRows(env.DB_FTS, "benchmarks/parity-v4/", repo),
    ).toBe(true);
    expect(await docPathPrefixHasIndexedRows(env.DB_FTS, "benchmarks/missing/", repo)).toBe(
      false,
    );
    expect(
      await docPathPrefixHasIndexedRows(
        env.DB_FTS,
        "benchmarks/parity-v4/",
        "t/other-repo",
      ),
    ).toBe(false);
  });
});

describe("fts D1: queryFts edge cases", () => {
  it("returns [] for an empty / whitespace query (no MATCH)", async () => {
    const repo = "t/empty";
    await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: "i:empty", type: "issue", repo, content: "something searchable" }));
    expect(await queryFts(env.DB_FTS, "", 10, { repo })).toEqual([]);
    expect(await queryFts(env.DB_FTS, "   ", 10, { repo })).toEqual([]);
  });

  it("respects topK", async () => {
    const repo = "t/topk";
    for (let i = 0; i < 5; i++) {
      await upsertFtsRow(
        env.DB_FTS,
        mkRow({ vectorId: `i:topk-${i}`, type: "issue", repo, content: `repeated common token number ${i}` }),
      );
    }
    expect((await queryFts(env.DB_FTS, "common", 2, { repo })).length).toBe(2);
  });
});

describe("BM25 order (sparse-index R-6)", () => {
  // Same length and same tokens apart from how often the query term occurs, stored in
  // neither best-first nor worst-first order. A diff goes to the trigram index, an issue
  // to the natural-language one.
  it.each(["issue", "diff"] as const)("returns the row with the lowest bm25() value first for type %s", async (type) => {
    const repo = `fts/bm25-${type}`;
    const contents = { mid: "zebra zebra other", worst: "zebra other other", best: "zebra zebra zebra" };
    for (const [name, content] of Object.entries(contents)) {
      await upsertFtsRow(env.DB_FTS, mkRow({ vectorId: `bm25-${type}-${name}`, repo, type, content }));
    }

    const hits = await queryFts(env.DB_FTS, "zebra", 10, { repo });
    expect(hits.map((h) => h.vectorId)).toEqual(["best", "mid", "worst"].map((name) => `bm25-${type}-${name}`));
    expect(hits[0].score).toBeLessThan(hits[1].score);
    expect(hits[1].score).toBeLessThan(hits[2].score);
    // The cut keeps the best rows, not the worst ones in best-first order.
    expect((await queryFts(env.DB_FTS, "zebra", 1, { repo })).map((h) => h.vectorId)).toEqual([`bm25-${type}-best`]);
  });
});
