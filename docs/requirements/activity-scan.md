# Activity scan (`search` scan mode)

## Purpose

Read "what changed in this period" in time order without a query, reaching old periods too, and let the caller tell "nothing there" apart from "not read to the end".

## Requirements

- **R-1 Switching to the scan** — When there are no `vector_ids` and `query` is empty or omitted, Vectorize, FTS5 and rerank are bypassed and rows of each surface (issues / PRs, releases, docs, Wiki pages, diffs, comments, reviews) are gathered from the structured store, ordered by `sort` `updated_desc` (default) or `created_desc`. A doc's URL encodes each path segment, so it points at that doc even when the path contains `#`, `?`, `%` or a space; `doc_path` is returned as the original path. A release's URL encodes its tag the same way, keeping any `/` in the tag as a separator.
- **R-2 Time window** — The window is the half-open `[since, until)`, applied as a store-side condition by each surface on its own time column (update time, publish time, commit date). Within the window, rows are read newest first up to each surface's cap. If the window holds rows, they are returned however old the window is.
- **R-3 Default window** — Omitting `since` uses 7 days before `until`; omitting `until` as well uses 7 days before now.
- **R-4 Doc path prefix** — `path_prefix` with `type: "doc"` is pushed into the store query, and returned rows are also checked by prefix match. However many newer docs lie outside the prefix, rows inside it are returned.
- **R-5 Truncation report and walking back** — The top level carries `truncated` and `next_until`.
  - `truncated` is `true` when a surface read up to its cap, the gathered rows were cut at the number one page handles (R-7), or the gathered entities exceed `top_k`.
  - `next_until` is the value to pass as the next `until` when there is more, `null` otherwise. Repeating with the same `since` until it is `null` reaches the rows of the window without gaps. The same entity may appear again on a later page.
  - Under `updated_desc`, the floor is the newest of these times: the oldest one read by each surface that read up to its cap, and the one where the row count of a page cut the rows. Rows older than the floor are left off the page, for a later one.
  - `next_until` is the time of the last returned representative when `top_k` cut the page, and the floor when only a surface cap or the row count did. It is set on a page that filters emptied too. The time of a folded row is never used.
  - `created_desc` orders by creation time while the window is on update time, so no value would walk it: `next_until` is always `null` and no floor applies.
  - Rows that share the boundary time of a page and did not fit on it are not reached (https://github.com/Liplus-Project/github-rag-mcp/issues/380).
- **R-6 Unmatched repository** — Only when there are zero candidates and every source completed, the time, type and path conditions are dropped and every structured-store surface is checked for rows of `repo`. If none has any, `repo` is listed in `filters_unmatched`. A repository present only outside the window or under another type gets `[]`. A failed check or invalid response lists nothing. The scan does not judge `path_prefix` mismatches.
- **R-7 Entity aggregation** — After time ordering and before the count cut, rows of the same entity are folded ([Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md)).
  - At most the first `min(top_k * 5, 100)` rows, after filtering and ordering, are folded into a page. This bounds the response and the sources saved in the retrieval history. A page may therefore hold fewer entities than `top_k`.
  - Under `updated_desc`, rows sharing the time of the cut are kept, so a page can exceed that number by those. Under `created_desc` the cut is exact.

## Scope

- `search` called without `query`. `vector_ids`, when present, take precedence ([Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md)).
- Rows are read from the structured store and carry no `vector_id`.

## Pass conditions

- **R-1** — The scan calls neither dense, sparse nor rerank. With one row on every surface, the rows of all surfaces are returned, newest update first when `sort` is omitted or `updated_desc`, newest creation first under `created_desc`. The URL of a doc whose path contains `#`, `?`, `%` and a space is encoded while its `doc_path` is unchanged. The URL of a plain alphanumeric path is unchanged. The URL of a release whose tag contains `#`, `%` and `/` is encoded with the `/` kept.
- **R-2** — Against an index of more than 1,200 rows, a wide old window and a narrow old window each return exactly their rows; the newest-side window still works. A row at `since` is included and a row at `until` is not. A window over the cap returns the newest rows up to the cap. Each surface windows on its own time column.
- **R-3** — Passing only `until` gives the window from 7 days before `until` to `until`.
- **R-4** — Docs inside the prefix are returned even when newer docs outside it would fill the cap.
- **R-5** — `truncated: true` when the store cap ended the read, the gathered rows were cut at the number one page handles, or the gathered entities are more than one page; `false` and `next_until: null` for an empty window. Even when one surface is read up to its cap and folds into a few entities while another holds older rows, or when only the row count ends each page and no surface is capped, walking back by `next_until` reaches every row, as a representative or in `same_entity.others`. A page that filters emptied can be walked back from. Under `created_desc`, `next_until` is `null`.
- **R-6** — A nonexistent full slug and a short repository name give `["repo"]`; an empty window on an existing repository gives `[]`. A repository present on any single surface gives `[]`. When one source is unavailable, no mismatch is asserted. No check runs when candidates exist, when there is no `repo`, or when the reads did not complete.
- **R-7** — As in the pass conditions of [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md). Without tied times, the representatives and `others` of a page total at most `min(top_k * 5, 100)` rows.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/literal-query.workers.test.ts` "gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode" (exercises the scan path). `src/hybrid-search.workers.test.ts` "scans by time without dense, sparse or rerank when the query is omitted", the same for "… is empty", and the three "collects every surface in time order, without vector_id, when sort is …" tests (omitted, `updated_desc`, `created_desc`). URL encoding: `src/scan.workers.test.ts` "encodes #, ?, % and a space in a doc's link and leaves doc_path as stored". Release URLs: "encodes # and % in a release's link, keeping the tag's /" in the same file.
- **R-2** — `src/scan.workers.test.ts` "reaches a wide old window (was: 0 results, index held 1,200+ rows)", "reaches a narrow old window and returns exactly its rows", "keeps the newest-side window working (the case that never broke)". `src/store.workers.test.ts` the recency window group ("reaches a window older than the newest `limit` rows", "treats the window as half-open: since inclusive, until exclusive", "caps inside the window, newest first, when the window overflows", "keeps the repo filter and the window independent", "passes `until` through the /recent-diffs endpoint", "omitting `until` still means up to now", "windows the other surfaces on their own timestamp column").
- **R-3** — `src/scan.workers.test.ts` "anchors the default `since` to `until` when only `until` is given".
- **R-4** — `src/scan.workers.test.ts` "pushes the prefix below the recency cap instead of starving matching docs".
- **R-5** — `src/scan.workers.test.ts` "flags truncated when the store cap ends the read", "flags truncated when the merged set is longer than the page", "reports an empty window as not truncated", "walks backwards page by page using next_until", "counts top_k in entities and pages from the last representative, not a folded row", "holds the page above the newest point where a surface stopped at its cap", "gives next_until for a page that filters emptied", "folds under created_desc without a floor or next_until", "reaches every row of the window by following next_until (top_k %i)", "keeps the rows that share the time the pool stops at", "stops the page at the newer of the pool's end and a surface's floor", "cuts the pool by creation time under created_desc", "reaches every row when the pool, not a surface, ends each page (top_k %i)". `src/hybrid-search.workers.test.ts` "returns folded rows and next_until in the response, and records the folded rows as sources (#374)".
- **R-6** — `src/scan.workers.test.ts` "distinguishes a missing full slug and a short repo name from an empty window", "includes repo present only in %s", "does not turn an unavailable structured source into absence". `src/scan.test.ts` "skips probe without repo and when candidates exist", "does not probe incomplete candidate reads", "reports only an explicit successful absence result". `src/mcp-stateless-contract.test.ts` "serializes scan filters_unmatched on zero-result responses".
- **R-7** — The tests of [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md) (the folding itself). `src/scan.workers.test.ts` "folds an issue and its comments, keeping the newest row's own fields", "marks recency across a file's doc row and its diffs", "does not fold releases or wiki pages", "folds at most min(top_k * 5, 100) rows a page, even if that leaves fewer entities than top_k", "cuts the pool by creation time under created_desc", "counts top_k in entities and pages from the last representative, not a folded row". `src/hybrid-search.workers.test.ts` "returns folded rows and next_until in the response, and records the folded rows as sources (#374)".

## Implementation

- [src/scan.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/scan.ts) — scan gathering, default window, repository check
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — per-surface time windows
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — mode switching and response
