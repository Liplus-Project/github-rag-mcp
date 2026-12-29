# Rerank (cross-encoder)

## Purpose

Re-read the fused candidates as query–body pairs and re-order them to raise precision at the top. When reranking cannot run, the search itself still succeeds.

## Requirements

- **R-1 On by default** — `rerank` defaults to `true`: the candidates after fusion and filtering (at most 50) are scored by `@cf/baai/bge-reranker-base` and ordered by that score. With `false`, the model is not called and fusion order is kept.
- **R-2 Input length** — Each pair is cut to 200 characters of query and 1700 characters of query plus body.
- **R-3 Body supply** — Sparse hits use the indexed body as they are. Bodies for dense-only hits are filled from D1 `search_docs` in one batched query. If that query fails, the search continues with the bodies already in hand.
- **R-4 Empty bodies** — Candidates with an empty body are excluded from the model input. If at most 1 remains, the model is not called, fusion order is returned and `rerank_applied` is `false`. Excluded candidates stay in the results.
- **R-5 Diff input** — For a diff whose stored body is below the ingest ceiling (8000 characters), whose commit message / file path / patch boundaries can be identified uniquely, and whose patch starts with a complete unified-diff hunk header, the input is the full path, the first commit-message line (at most 120 characters), then the head of the patch. Path, headline and separators take at most half of the body budget; the rest goes to the patch. Diffs that do not qualify, and non-diffs, fall back to a bounded raw prefix. Sparse-supplied and D1-supplied bodies yield the same input. Stored bodies are not changed.
- **R-6 Reporting** — `rerank_applied: true` only when at least one result received a score. On a model call failure, an unexpected response or zero scores, fusion order is kept, `rerank_applied: false` is returned, and the search succeeds. If `rerank_applied` is `true`, at least one result has a non-null `rerank_score`.

## Scope

- `search` in search mode ([Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-5). It does not run when `sort` is `updated_desc` or `created_desc`, when at most one candidate is left after filtering, in the activity scan, or in content fetch.
- The model is primarily English; ranking quality on Japanese candidates can be lower. Supplying bodies makes the model run; it does not make it multilingual.
- Used within Workers AI Free's 10,000 neurons per day.

## Pass conditions

- **R-1** — Every candidate with a body is scored once; with `rerank: false`, the model is not called.
- **R-2** — Short pairs are untouched; long pairs have the query cut to 200 characters and the body to the remainder.
- **R-3** — A body is obtained for a row no FTS5 query would have matched, many IDs are read in one query, and unknown IDs drop out without an exception.
- **R-4** — When every candidate's body is empty, the model is not called and the scored result is empty (not applied). The same holds with one candidate that has a body, and a search returns fusion order even when that candidate ranks lowest in it. Removing empty candidates does not shift the remaining candidates' IDs.
- **R-5** — Whatever the query length (0, 42, 500 characters), room is left for the patch. A short patch goes in whole and a long headline is cut. Diffs whose boundaries cannot be verified, non-diffs and bodies at the ingest ceiling get the raw prefix. Sparse and D1-supplied bodies give the same input and stored bytes do not change.
- **R-6** — A model exception or unexpected response yields a null score result and fusion order is kept. An empty score result is treated as not applied.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/rerank.test.ts` "scores every candidate once content is supplied, and reports applied". `src/hybrid-search.workers.test.ts` "scores the candidates and sorts by that score when rerank is omitted", the same for "… is true", "does not call the model and keeps the fusion order when rerank is false".
- **R-2** — `src/rerank.test.ts` "leaves short pairs untouched", "truncates the query to its own budget and the content to the remainder".
- **R-3** — `src/graph.workers.test.ts` "returns content for a row that no FTS5 query would have matched", "fetches many vector IDs in one batched query (no per-candidate fan-out)", "omits unknown vector IDs instead of throwing, so backfill degrades partially", "returns an empty map for an empty id list without issuing a query". `src/hybrid-search.workers.test.ts` "goes on with the content it has when the content backfill fails".
- **R-4** — `src/rerank.test.ts` "returns [] and skips the AI call when every candidate has empty content", "returns [] for an empty candidate list without calling the AI binding", "returns [] without an AI call when only one candidate has content", "excludes empty-content rows from the AI payload but still scores the rest", "preserves IDs when blank candidates are removed before preparing diffs". `src/hybrid-search.workers.test.ts` "keeps the fusion order and reports rerank as not applied".
- **R-5** — `src/rerank.test.ts` "reserves patch space using a query of %i characters" (0 / 42 / 500), "keeps all of a short real patch and caps a long headline", "uses raw bounded prefixes for unverifiable boundaries and non-diff candidates", "falls back at the ingestion cap even when only a quoted path/hunk survived", "preserves the headline at the path budget boundary and retains the candidate cap". `src/diff-rerank.workers.test.ts` "sends the same verified path/patch from sparse and dense backfill without rewriting stored bytes".
- **R-6** — `src/rerank.test.ts` "treats null (call error / malformed response) as not applied", "treats an empty array as NOT applied (the #172 defect)", "treats a non-empty result set as applied", "returns null (not []) when the AI call throws, so the caller keeps fusion order", "returns null on an unexpected response shape".

## Implementation

- [src/rerank.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/rerank.ts) — input preparation, model call, applied judgement
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — body supply and applying scores to results
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — batched body read from `search_docs`
