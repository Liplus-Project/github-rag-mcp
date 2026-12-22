# Document full text and matched context (`doc_context: matched`)

## Purpose

Make doc and Wiki text beyond the ingest ceiling (8000 characters) findable by term match, and return the matched passage of the original as a verified excerpt — without changing default search or ingestion.

The detailed contracts are in [Doc/wiki full sparse sources](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/6-full-sparse-sources.ja.md) and [Matched document context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/7-matched-context.ja.md) (Japanese only).

## Requirements

- **R-1 Off by default** — Full-text storage at ingest is enabled by `DOC_SPARSE_CONTEXT_ENABLED` (false when omitted). When false, no full text is generated or fetched, no extra D1 call is made, and the full-text tables (migration 0009) are not touched. The 8000-character prefix index, one vector per source, content fetch and the relationship graph are unchanged.
- **R-2 Storing full text** — For each doc and Wiki page, the full text — path (slug for Wiki) + two newlines + body — is stored with its version (blob SHA for docs, body SHA-256 for Wiki), hashes and byte counts, and indexed in a separate full-text FTS. Anything over 256 KiB raw, 512 KiB segmented, or 1 MiB for the whole row is `out_of_range` and treated as prefix-only. When enabled, ingestion writes prefix and full text in one D1 batch before advancing the structured-store version, and does not advance it on failure.
- **R-3 Version consistency** — A prefix update invalidates the old full text; a delete removes the full text and its FTS. When a prefix update races full-text preparation, writes are guarded by comparing version and prefix content (compare-and-swap), so neither overwrites the other.
- **R-4 Operator path for preparation** — `POST /admin/backfill-doc-sparse?repo=owner/repo&type=doc|wiki_doc` returns a plan by default and writes only with `apply=true`. `limit` defaults to 5 (max 10), `max_bytes` defaults to and caps at 1 MiB, and `cursor` is a `search_docs` rowid. The original is fetched from GitHub and its version hash verified before storing; no embedding is called. On a retryable error or an exhausted remaining budget, the cursor stays before that source. `POST /admin/doc-sparse-stats` returns preparation counts. Both authenticate by exact match of the `GITHUB_TOKEN` header against the Worker secret, and answer 401 when the secret is unset or empty.
- **R-5 Matched search** — `doc_context: matched` is accepted only with a non-empty `query` and `type: doc` / `wiki_doc`. Shared filters are applied before the count cut; prepared sources are searched through the full-text FTS and the rest through the prefix FTS. Strict precedes relaxed, ranks within each population are combined with the same RRF constant, and one vector gets one vote. With `doc_context` omitted or `prefix`, search is unchanged.
- **R-6 Coverage report** — The response's `doc_context_coverage` carries counts over the whole target scope before term matching (total, full, prefix_only, unprepared, out_of_range, stale) and a status (complete / partial / unprepared / unavailable).
- **R-7 Matched excerpt** — For candidates (at most 50), a contiguous range of the stored original (at most 1400 UTF-16 units) is returned as `matched_context` after verifying version, hashes, segmentation, a unique fragment and surrogate boundaries, and the same string is used as reranker input. When verification fails, the source is kept and the previous body is returned with a reason (`matched_context_fallback`). Read budgets: 1 MiB raw in total; per source 256 KiB raw, 512 KiB segmented, 1 MiB row.
- **R-8 When full text cannot be read** — If reading the full-text FTS fails, status becomes `unavailable` and the previous prefix candidates are returned, prepared sources included.

## Scope

- The operator path and enabling full-text storage require migration 0009. Default ingestion and search work without it.
- The later part of unprepared sources cannot be searched. The budgets are initial engineering values, not proof that the runtime's CPU and heap fit.
- `matched_context` is the indexed original, a separate field from the latest body of `include_content`.

## Pass conditions

- **R-1** — Without migration 0009 applied, default ingestion and search work. By default no full-text row is created.
- **R-2** — Japanese and CRLF bodies keep their raw text, hashes and segmentation. A UTF-8 boundary exactly at the limit is accepted and the next byte is out of range. Out-of-range sources do not enter the full-text FTS. The store advances only after D1 succeeds. A term found only in the later part finds the source as a single row, and prefix candidates are unchanged.
- **R-3** — After a prefix update or delete, writes from a stale snapshot are rejected and the old full text is invalidated. A failure of the same batch rolls the prefix change back.
- **R-4** — Calls without authentication and invalid scopes are rejected. A plan writes nothing, and re-running apply adds nothing. A concurrent update is reported as a conflict without overwriting. A source deferred by the remaining budget is retried on the next call, and the cursor stays on retryable errors. Originals are read with the App installation token while admin authentication stays on `GITHUB_TOKEN`. The stats count only the documents of the given repository and type, by preparation status. Wiki history or hashes that cannot be fetched are not invented.
- **R-5** — A term in the later part finds the source, and results with omitted or `prefix` are unchanged. Strict precedes relaxed, ties are stable, and each source gets one vote.
- **R-6** — With partial preparation, the whole target scope before term matching is counted.
- **R-7** — The returned excerpt equals the stored original's UTF-16 range; on mismatches in Unicode, duplicate fragments, segmentation, path, hash or version, no excerpt is returned and a reason is. Large candidates are skipped and later ones handled; original reads go five at a time, at most 50 in total.
- **R-8** — When the full-text query or schema fails, every prefix candidate remains and `unavailable` is returned.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`). In test names, `${type}` expands to `doc` / `wiki_doc` and `${race}` to the race kinds (`same-fields-C`, `same-fields-C-plan`, `delete`, `batch-failure`).

- **R-1** — `src/doc-sparse.workers.test.ts` "keeps default-off doc/wiki ingest and retrieval usable before migration 0009", "writes full doc/wiki and advances store only after D1 success; default off adds no owner".
- **R-2** — `src/doc-sparse.test.ts`, every test. `src/doc-sparse.workers.test.ts` "indexes the tail independently, remains one row, leaves prefix candidates unchanged", "keeps out-of-range owners out of FTS and removes owners on repo-wide delete", "writes full doc/wiki and advances store only after D1 success; default off adds no owner".
- **R-3** — `src/doc-sparse.workers.test.ts` "rejects stale snapshots after prefix update/delete and invalidates the old full row", "rolls prefix changes back when the same D1 batch fails", "refuses/rolls back ${race} during version repair for ${type}".
- **R-4** — `src/doc-sparse.workers.test.ts` "requires operator authentication and rejects invalid/broad scopes", "plans without writes, applies a legacy prefix without embedding, and skips a rerun", "reports a concurrent update as conflict without overwriting it", "resumes a source deferred by the remaining byte budget rather than skipping it", "retains the cursor at retryable errors and resumes from the same source", "reads blobs with the App installation token while admin auth stays on GITHUB_TOKEN", "does not invent wiki history or hashes when the bounded reader cannot acquire it". "reports the preparation counts of the requested repository and type only" (stats response).
- **R-5** — `src/matched-context.workers.test.ts` "finds the tail with flag false, preserves prefix/default and returns exact indexed UTF16 slice", "ranks strict before relaxed across both corpora, with stable ties and one sparse vote", "retains legacy trigram prefix evidence for both prepared and unprepared doc owners", "supports wiki, dense-only fallback and exact model text, and rejects incompatible modes".
- **R-6** — `src/matched-context.workers.test.ts` "splits partial preparation, scopes metadata before LIMIT, and reports all scope rows before term matching".
- **R-7** — `src/matched-context.workers.test.ts` "validates Unicode, duplicate fragments, segmentation, path/hash/version and span guards", "rejects update/delete races, unknown position, stale owners and raw read failure without losing candidates", "skips large candidates, respects cumulative raw budget, batches five and caps selected raw reads at 50", "allocates raw by sparse keyword rank and vector ties after the fusion candidate cap".
- **R-8** — `src/matched-context.workers.test.ts` "keeps every prefix owner if full query/schema fails and exposes unavailable".

## Implementation

- [src/doc-sparse.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/doc-sparse.ts) — full-text assembly and limits
- [src/backfill-doc-sparse.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-doc-sparse.ts) — operator path
- [src/matched-context.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/matched-context.ts) — matched search and excerpt verification
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — full-text and prefix FTS search
- [migrations/0009_doc_sparse_sources.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0009_doc_sparse_sources.sql) — full-text tables
