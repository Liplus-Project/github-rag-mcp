# Full-text index (sparse, D1 FTS5)

## Purpose

Catch the term matches that semantic vectors miss — code identifiers, SHAs, proper nouns, Japanese phrases — with a BM25 full-text index.

## Requirements

- **R-1 Two tokenizers** — Each `search_docs` row goes into exactly one FTS5 table according to its type: diffs into the trigram table with their raw body, everything else (issues, PRs, releases, docs, Wiki pages, comments, reviews) into the porter + unicode61 table with their segmented body. A row's update or delete reaches only the table it is in and does not damage the opposite table.
- **R-2 Japanese segmentation** — Text containing even one kana or kanji goes through the same word segmentation (`Intl.Segmenter`) on both the indexing and the query side. Text without CJK passes through unchanged. The raw body is kept separately and used for reranker input and the trigram index.
- **R-3 Query construction** — The natural-language side builds its `MATCH` string from the segmented query, the trigram side from the raw query. Each token is wrapped in double quotes, with inner `"` doubled. A whitespace-only query issues no `MATCH`.
- **R-4 Two tiers** — The natural-language side runs, in one query, a strict arm requiring every token and a relaxed arm requiring any token, and always orders strict hits first. A row returned by both keeps its better entry before the count cut. The trigram side runs strict only.
- **R-5 Filters** — Repo, type, state, milestone and doc path prefix are applied as SQL conditions before matching. Repo is an exact full-slug match.
- **R-6 Ranking** — Rows are ordered by BM25 (lower is better), converted to ranks for fusion ([Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-3).
- **R-7 Re-segmenting existing rows** — `POST /admin/backfill-fts-segments` re-segments unsegmented existing rows in batches over a rowid cursor. Already-segmented rows are skipped without a write, so an interrupted run can restart from the beginning.

## Scope

- Deployments whose D1 database has the migrations in `migrations/` applied. D1 cannot load custom tokenizers, so segmentation runs in the Worker.
- Segmentation mistakes (how katakana words are split, for example) go through both index and query alike, so they can lower precision but not recall.

## Pass conditions

- **R-1** — A diff row matches on an identifier substring. After updating or deleting a row in one table, searches on the other table still work. Re-writing the same vector ID replaces the FTS5 content, and a deleted row no longer matches.
  - On failure: the current-generation tables can be rebuilt per tokenizer without reading the corrupt older generation.
- **R-2** — A Japanese phrase query returns sparse candidates. English text is byte-identical to the unsegmented form. Segmenting segmented text changes nothing. The body in search results is the raw, unsegmented body.
- **R-3** — Tokens containing quotes and whitespace-only input are handled correctly.
- **R-4** — For both Japanese and English, short, medium and long queries keep sparse hits. On a short query, an all-token hit ranks above partial matches. A document sharing only a particle ranks below a real match. At no length does a document sharing no token come back.
- **R-5** — Repo, type and path prefix conditions narrow the candidates, and specifying `wiki_doc` does not change the unfiltered set.
- **R-6** — On both the natural-language and the trigram side, rows come back from the lowest BM25 value (the row holding the query term most often) up, and a count cut keeps the lowest. Rank conversion is [Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-3.
- **R-7** — Unsegmented rows are re-segmented in batches, and a second run writes nothing. An empty range reports the scan as exhausted.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/fts.workers.test.ts` "indexes a diff row (code tokenizer) and matches an identifier substring", "re-upserting the same vector_id re-syncs the FTS mirror (ON CONFLICT + update trigger)", "removes the row and its FTS mirror (no orphan hit)", "keeps the opposite tokenizer healthy across updates and deletes", "backfills healthy current-generation indexes without reading the corrupt v1 indexes", "survives index -> update -> delete without corrupting the nat index".
- **R-2** — `src/segment.test.ts`, every test. `src/fts.workers.test.ts` "returns sparse candidates for the #180 reproduction phrase", "still matches a single Japanese word", "returns the RAW content, not the segmented form (reranker input)", "matches an English term inside a mixed-language document", "keeps English phrase matching intact (no regression)".
- **R-3** — `src/fts.test.ts` the escapeFtsQuery group. `src/fts.workers.test.ts` "tolerates punctuation in the query (token-less phrases)", "returns [] for an empty / whitespace query (no MATCH)".
- **R-4** — `src/fts.workers.test.ts` "ranks a real match above a document sharing only a particle (#186 relaxed tier)", "keeps sparse hits at short / medium / long Japanese query lengths", "keeps sparse hits at short / medium / long English query lengths", "still returns nothing when the query shares no token at any length", "keeps the strict (all-token) hit ahead of partial matches on a short query", "deduplicates across tiers and still respects topK", "does not match a Japanese phrase that shares no token".
- **R-5** — `src/fts.workers.test.ts` "filters by repo", "filters by type within a repo", "narrows to wiki_doc without changing the unfiltered set", "pre-filters doc candidates by repository-relative path prefix", "matches the full slug exactly (no prefix or suffix match)".
- **R-6** — `src/fts.workers.test.ts` "returns the row with the lowest bm25() value first for type issue", the same for "… for type diff".
- **R-7** — `src/fts.workers.test.ts` "re-segments migration-seeded rows in batches, resumably and idempotently", "reports an exhausted scan on an empty range".

## Implementation

- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — FTS5 reads and writes, query construction, two tiers
- [src/segment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/segment.ts) — word segmentation
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-fts-segments`
- [migrations/0005_fts5_tokenizer_isolation.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0005_fts5_tokenizer_isolation.sql) — per-tokenizer table isolation
- [migrations/0006_fts5_segmented_nat_index.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0006_fts5_segmented_nat_index.sql) — segmented body column
