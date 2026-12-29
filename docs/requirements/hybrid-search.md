# Search (`search` search mode)

## Purpose

Whether the agent asks in natural language, by identifier or by number, pull back the GitHub state it needs now (issues, PRs, releases, docs, Wiki pages, diffs, comments, reviews) from both semantic closeness and term matches, in few calls.

## Requirements

- **R-1 Mode selection** — `search` is one tool with three modes. With `vector_ids` it is content fetch ([Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md)); with an empty or omitted `query` it is the activity scan ([Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md)); otherwise it is search mode.
- **R-2 Candidate retrieval** — Embed the query and query Vectorize (dense) and D1 FTS5 (sparse, [Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md)) in parallel. Repo, state, type, milestone and doc `path_prefix` pre-filter both sides. Internal retrieval fetches `top_k × 5` (max 50). `top_k` defaults to 10, max 50.
- **R-3 Fusion** — Combine both rankings with Reciprocal Rank Fusion: `score = Σ 1 / (60 + rank)` (1-based rank; a candidate present in only one ranking gets only that ranking's contribution), sorted by score descending.
- **R-4 Post-filters** — `labels` (all must be present), `assignee` and the update-time window `[since, until)` are applied to the fused candidates. Under `doc_context: "matched"`, the full-text candidates are also restricted by the same conditions when they are fetched. A `since` or `until` that reads as a date is compared after being rewritten in the same UTC form as R-2 of [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md), and the response reports that value. A value that is no date, or whose rewritten year is not four digits, is used as it is.
- **R-5 Rerank and aggregation** — By default the filtered candidates are re-ordered by a cross-encoder ([Rerank](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.md)), rows of the same entity are folded into one ([Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md)), and the result is cut to `top_k` entities.
- **R-6 Fusion switch** — `fusion` is `rrf` (when omitted), `dense_only` or `sparse_only`. The input schema declares no default, so an omitted `fusion` stays distinguishable from an explicit `rrf`.
- **R-7 Literal-query hint** — When `fusion` is omitted and the trimmed query is a single literal token (`#` plus ASCII digits, ASCII digits only, or a 7–40 character hex string containing at least one digit), the response carries `hint: { reason: "literal_query", suggest: { fusion: "sparse_only" }, message }`. Apart from `hint`, the response equals that of a call with explicit `fusion: "rrf"`. Calls with an explicit `fusion`, natural-language queries, scan and fetch get no hint.
- **R-8 Returned fields** — Each result carries repository, type, state, labels, milestone, assignees, URL, fused score, `vector_id`, and `dense_score`, `sparse_score`, `dense_rank`, `sparse_rank`, `rerank_score`. The top level carries `fusion`, `dense_candidates`, `sparse_candidates`, `rerank_requested`, `rerank_applied` and `filters_unmatched`. A doc's URL encodes each path segment, so it points at that doc even when the path contains `#`, `?`, `%` or a space. It is a `blob/HEAD` link, so it opens whatever the default branch is called. `doc_path` is returned as the original path. A release's URL encodes its tag the same way, keeping any `/` in the tag as a separator.
- **R-9 Unmatched filters** — `repo` is an exact full-slug (`owner/repo`) match. Only when there are zero candidates is an existence check run: if the given repository has no indexed row, `repo` is listed in `filters_unmatched`; if the repository exists but holds no doc under `path_prefix`, `path_prefix` is listed. `filters_unmatched` is always present, and `[]` means no mismatch was confirmed. When the check itself fails, nothing is listed.
- **R-10 Doc path prefix** — `path_prefix` is accepted only with `type: "doc"`. It is a repository-relative directory ending in `/`, containing no leading `/`, backslash, NUL, empty segment, or `.` / `..`, and at most 64 UTF-8 bytes. Invalid values are rejected. The match includes only paths starting with that prefix, not sibling directories.
- **R-11 Time order** — With `sort` `updated_desc` or `created_desc`, results are ordered by update time, newest first, instead of by score. The index holds no creation time, so `created_desc` also orders by update time, and the description of `sort` says so. Only the [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md) orders by creation time.

## Scope

- `search` called by a signed-in user through the bridge ([MCP surface](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.md)).
- What returns is indexed state, not GitHub's latest. Where the latest aggregate of linked PRs, branches, CI or sub-issues is needed, the caller supplements with `gh` or the webhook side.

## Pass conditions

- **R-1** — With `vector_ids`, the call is a content fetch even when `query` is given; with an empty `query`, dense, sparse and rerank are not used.
- **R-2** — A repo, type or path-prefix filter restricts both dense and sparse candidates. With `top_k` 3, 15 candidates are fetched from each side; with it omitted or 50, 50 from each side, and an omitted `top_k` returns 10 results. 51 is rejected.
- **R-3** — A candidate in both rankings carries the sum of contributions; one in a single ranking carries that contribution (the other null); results come back in descending score. `k` is 60.
- **R-4** — Only candidates carrying every requested label remain. A whole-second `since` includes the rows of its second, with or without a fraction, and a whole-second `until` excludes them. The same time given with a UTC offset gives the same result. Under `doc_context: "matched"`, the count of full-text candidates is limited to the window too. The response's `since` and `until` are in UTC with milliseconds. A value that is no date is compared, and reported, unchanged.
- **R-5** — `top_k: 10` returns at most 10 entities after folding.
- **R-6** — `sparse_only` does not query dense; `dense_only` does not query sparse.
- **R-7** — Queries like `#251` or `2bf5ed5` get a `hint` only when `fusion` is omitted, with counts, ranks and scores equal to explicit `rrf`. Hex-letter-only words such as `defaced`, multiple tokens, and tokens with words attached get none.
- **R-8** — Every result carries `vector_id` and the debug scores and ranks; without rerank, `rerank_score` is null. A doc's URL uses `blob/HEAD`. The URL of a doc whose path contains `#`, `?`, `%` and a space is encoded while its `doc_path` is unchanged. The URL of a plain alphanumeric path is unchanged. The URL of a release whose tag contains `#`, `%` and `/` is encoded with the `/` kept.
- **R-9** — A nonexistent repository or a short repository name gets `filters_unmatched: ["repo"]`; a genuine zero-hit search on an existing repository gets `[]`. With candidates present, no check read happens. When the repository is unmatched, `path_prefix` is not blamed.
  - On failure: when the check read fails, the result is `[]` and no mismatch is asserted.
- **R-10** — `docs/` is accepted; `docs`, `/docs/` and `docs/../x/` are rejected, and a `type` other than `doc` cannot use it. The 64-byte check counts UTF-8 bytes, not JavaScript characters. `docs-old/` is outside the `docs/` range.
- **R-11** — With a `query`, both `updated_desc` and `created_desc` return the newest update first, not the score order. The description of `sort` states that `created_desc` with a `query` orders by update time.

## Verification

CI runs the root `npm test` and `npm test` in `mcp-server/` (`.github/workflows/ci.yml`).

- **R-1** — `src/literal-query.workers.test.ts` "gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode" (exercises the mode branches). `src/hybrid-search.workers.test.ts` the mode selection group ("fetches the named rows when vector_ids is given with a query", "scans by time without dense, sparse or rerank when the query is empty" and three more).
- **R-2** — `src/fts.workers.test.ts` "filters by repo", "filters by type within a repo", "pre-filters doc candidates by repository-relative path prefix" (sparse side). `src/hybrid-search.workers.test.ts` the eight "restricts the dense and the sparse candidates by …" tests (repo, state, type, milestone and `path_prefix` on both sides; the dense side is checked against a Vectorize stand-in that applies the filter it is given), the three "fetches top_k x 5 candidates up to 50 from each side when top_k is …" tests (3, omitted, 50), "rejects a top_k above 50".
- **R-3** — `src/fts.test.ts` the reciprocalRankFusion group ("pins the RRF formula score = sum 1/(k+rank), default k=60" and the rest).
- **R-4** — `src/hybrid-search.workers.test.ts` the four "keeps only the fused candidates that carry …" tests (one label, every one of several labels, `assignee`, both together; that the filters run after fusion is checked by the candidate counts, and the ranks and scores of what is left, equalling those of the unfiltered call). The time window is checked by the time window group of the same file: "keeps the dense and the sparse rows inside bounds given as …" and "restricts the doc_context=matched candidates in SQL to bounds given as …", two tests each (whole seconds, a UTC offset), and "compares a value that is no date as it is".
- **R-5** — The tests of [Rerank](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.md) and [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md).
- **R-6** — `mcp-server/test/search-tool-schema.test.js` "fusion guidance names sparse_only for exact strings and the literal-query hint" (description). `src/hybrid-search.workers.test.ts` the fusion switch group ("queries both sides and joins them when fusion is omitted", the same for "… is rrf", "does not query the sparse side under dense_only", "does not embed the query or query the dense side under sparse_only").
- **R-7** — `src/literal-query.test.ts` the isLiteralQuery and literalQueryHint groups. `src/literal-query.workers.test.ts` "adds the hint to a default call and leaves the response otherwise equal to explicit rrf", "gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode".
- **R-8** — `src/mcp-stateless-contract.test.ts` "publishes the full search schema over the modern wire". URL encoding: `src/hybrid-search.workers.test.ts` "encodes #, ?, % and a space in a doc's link and leaves doc_path as stored". Release URLs: "encodes # and % in a release's link, keeping the tag's /" in the same file.
- **R-9** — `src/fts.test.ts` the detectUnmatchedFilters group ("flags repo when the filter value selects no indexed row" and six more). `src/fts.workers.test.ts` "separates an unmatched repo filter from a genuine zero-hit search", "matches the full slug exactly (no prefix or suffix match)", "checks the prefix inside the selected repository". `mcp-server/test/search-tool-schema.test.js` "repo description states the full-slug exact match and the unmatched-filter signal".
- **R-10** — `src/path-prefix.test.ts`, every test. `mcp-server/test/search-tool-schema.test.js` "path_prefix is exposed as a doc-only directory filter".
- **R-11** — `src/hybrid-search.workers.test.ts` the two "orders by update time, not score, when sort is …" tests. `mcp-server/test/search-tool-schema.test.js` "descriptions state where vector_id is absent and what created_desc orders by" (description).

## Implementation

- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — `search` processing flow
- [src/search-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/search-contract.ts) — input/output contract
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — sparse search, RRF, unmatched-filter detection
- [src/literal-query.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/literal-query.ts) — literal-query detection
- [src/window-bound.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/window-bound.ts) — rewriting the bounds of the time window
- [src/path-prefix.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/path-prefix.ts) — doc path prefix
