# Activity scan (`search` scan mode)

## Purpose

Read "what changed in this period" in time order without a query, reaching old periods too, and let the caller tell "nothing there" apart from "not read to the end".

## Requirements

- **R-1 Switching to the scan** — When there are no `vector_ids` and `query` is empty or omitted, Vectorize, FTS5 and rerank are bypassed and rows of each surface (issues / PRs, releases, docs, Wiki pages, diffs, comments, reviews) are gathered from the structured store, ordered by `sort` `updated_desc` (default) or `created_desc`.
- **R-2 Time window** — The window is the half-open `[since, until)`, applied as a store-side condition by each surface on its own time column (update time, publish time, commit date). Within the window, rows are read newest first up to each surface's cap. If the window holds rows, they are returned however old the window is.
- **R-3 Default window** — Omitting `since` uses 7 days before `until`; omitting `until` as well uses 7 days before now.
- **R-4 Doc path prefix** — `path_prefix` with `type: "doc"` is pushed into the store query, and returned rows are also checked by prefix match. However many newer docs lie outside the prefix, rows inside it are returned.
- **R-5 Truncation report** — The top level carries `truncated`, `true` when a surface read up to its cap or the gathered rows exceed `top_k`. The caller can walk back by using the oldest returned time as the next `until`.
- **R-6 Unmatched repository** — Only when there are zero candidates and every source completed, the time, type and path conditions are dropped and every structured-store surface is checked for rows of `repo`. If none has any, `repo` is listed in `filters_unmatched`. A repository present only outside the window or under another type gets `[]`. A failed check or invalid response lists nothing. The scan does not judge `path_prefix` mismatches.
- **R-7 Entity aggregation** — After time ordering and before the count cut, rows of the same entity are folded ([Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md)).

## Scope

- `search` called without `query`. `vector_ids`, when present, take precedence ([Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md)).
- Rows are read from the structured store and carry no `vector_id`.

## Pass conditions

- **R-1** — The scan calls neither dense, sparse nor rerank. With one row on every surface, the rows of all surfaces are returned, newest update first when `sort` is omitted or `updated_desc`, newest creation first under `created_desc`.
- **R-2** — Against an index of more than 1,200 rows, a wide old window and a narrow old window each return exactly their rows; the newest-side window still works. A row at `since` is included and a row at `until` is not. A window over the cap returns the newest rows up to the cap. Each surface windows on its own time column.
- **R-3** — Passing only `until` gives the window from 7 days before `until` to `until`.
- **R-4** — Docs inside the prefix are returned even when newer docs outside it would fill the cap.
- **R-5** — `truncated: true` when the store cap ended the read or the gathered set is longer than one page; `false` for an empty window. Walking back by the oldest returned time reaches every row page by page.
- **R-6** — A nonexistent full slug and a short repository name give `["repo"]`; an empty window on an existing repository gives `[]`. A repository present on any single surface gives `[]`. When one source is unavailable, no mismatch is asserted. No check runs when candidates exist, when there is no `repo`, or when the reads did not complete.
- **R-7** — As in the pass conditions of [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md).

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/literal-query.workers.test.ts` "gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode" (exercises the scan path). `src/hybrid-search.workers.test.ts` "scans by time without dense, sparse or rerank when the query is omitted", the same for "… is empty", and the three "collects every surface in time order, without vector_id, when sort is …" tests (omitted, `updated_desc`, `created_desc`).
- **R-2** — `src/scan.workers.test.ts` "reaches a wide old window (was: 0 results, index held 1,200+ rows)", "reaches a narrow old window and returns exactly its rows", "keeps the newest-side window working (the case that never broke)". `src/store.workers.test.ts` the recency window group ("reaches a window older than the newest `limit` rows", "treats the window as half-open: since inclusive, until exclusive", "caps inside the window, newest first, when the window overflows", "keeps the repo filter and the window independent", "passes `until` through the /recent-diffs endpoint", "omitting `until` still means up to now", "windows the other surfaces on their own timestamp column").
- **R-3** — `src/scan.workers.test.ts` "anchors the default `since` to `until` when only `until` is given".
- **R-4** — `src/scan.workers.test.ts` "pushes the prefix below the recency cap instead of starving matching docs".
- **R-5** — `src/scan.workers.test.ts` "flags truncated when the store cap ends the read", "flags truncated when the merged set is longer than the page", "reports an empty window as not truncated", "walks backwards page by page using the oldest row returned".
- **R-6** — `src/scan.workers.test.ts` "distinguishes a missing full slug and a short repo name from an empty window", "includes repo present only in %s", "does not turn an unavailable structured source into absence". `src/scan.test.ts` "skips probe without repo and when candidates exist", "does not probe incomplete candidate reads", "reports only an explicit successful absence result". `src/mcp-stateless-contract.test.ts` "serializes scan filters_unmatched on zero-result responses".
- **R-7** — The tests of [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md) (the folding itself). That scan rows are folded: none.

## Implementation

- [src/scan.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/scan.ts) — scan gathering, default window, repository check
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — per-surface time windows
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — mode switching and response
