# Content fetch (`vector_ids` and `include_content`)

## Purpose

Let the caller read the body of a row found by search with the same tool, without switching to `gh` or grep, and tell from the response shape whether the body is the index's copy or GitHub's latest.

## Requirements

- **R-1 Stored-content fetch** — Given `vector_ids`, return the body the index holds for those rows, for every indexed type (issue, PR, comment, review, inline review comment, release, diff, doc, Wiki page). Bodies are read from D1; no GitHub API call is made.
- **R-2 Precedence and filters** — With `vector_ids`, `query`, ordering and every filter are ignored. At most 50 IDs per call.
- **R-3 Provenance** — The response carries `content_source: "index"` and `content_max_chars` (the 8000-character ingest ceiling); each row carries `content_chars` and `content_truncated`, which is `true` when the length has reached the ceiling.
- **R-4 Row identity** — Each row carries the `vector_id` it was asked for and its per-type identity (release tag, doc path, Wiki slug, diff commit SHA and file path, an inline review comment's diff position, a comment's parent number).
- **R-5 Partial success** — Unknown or stale IDs are listed in `not_found` and the remaining rows are returned. A repeated ID returns one row, and blank IDs are ignored. No error even when none resolve.
- **R-6 Handing out `vector_id`** — Search-mode results, and each `same_entity.others` entry, carry `vector_id`. Scan rows do not. A `vector_id` is a handle for reaching a row from a result, not a durable identifier.
- **R-7 Inlining the latest body** — With `include_content: true`, the bodies of the top doc results are read from the GitHub contents API and those of Wiki results from `raw.githubusercontent.com/wiki`, and inlined, at most 5 of each type. Rows other than docs and Wiki pages are unaffected. A doc whose path contains `#`, `?`, `%` or a space is read too, through a URL with each path segment encoded. Docs are read with the Worker's read token ([Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md)), and only the repository and path of an indexed row are read. A row whose body could not be read carries `content_error` instead of a body: `{ "reason": "github_status", "status": <GitHub's status> }`, or `{ "reason": "fetch_failed" }` for any other failure. The token and GitHub's answer are not included, and the search itself succeeds.

## Scope

- `search` fetch mode (R-1–R-5) and search mode (R-6, R-7).
- The stored body is the embedding input, cut at 8000 characters. When the latest full body is needed, use `include_content` or read GitHub.

## Pass conditions

- **R-1** — Bodies for rows of all nine types come back in one call.
- **R-2** — With `vector_ids`, `query`, the sort order and filters do not change the result. 50 IDs are accepted and 51 rejected.
- **R-3** — A body under the ceiling has `content_truncated: false`; a body at the ceiling `true`. Length counts characters, not bytes. A row with no body column returns an empty body.
- **R-4** — Releases get their tag, docs their path, Wiki pages their slug, diffs their commit locator, inline review comments their diff locator, comments their parent number. Issue rows get no type-specific fields.
- **R-5** — Unknown IDs go to `not_found` while the other rows return. The call succeeds when every ID is unknown. A repeated ID yields one row and a blank ID does not appear in `not_found`. An empty ID list issues no query.
- **R-6** — Passing the `vector_id` of each search-mode result and each `same_entity.others` entry returns that row's body. Scan rows have no `vector_id`.
- **R-7** — With six docs and six wiki pages, only the top five of each carry a body read from GitHub; the sixth and the issue row carry none. Without `include_content`, GitHub is not read. A doc whose path contains `#`, `?`, `%` and a space has its own body read. Docs are read with the Worker's read token, not the user's. When GitHub refuses, the connection fails, the answer holds no body, or no token can be obtained, the search succeeds and only the rows that could not be read carry `content_error`, which holds neither the token nor GitHub's answer.

## Verification

CI runs the root `npm test` and `npm test` in `mcp-server/` (`.github/workflows/ci.yml`).

- **R-1** — `src/fetch.workers.test.ts` "returns content for all nine surfaces in one call", "returns the non-doc bodies that had no retrieval path before #239".
- **R-2** — `src/hybrid-search.workers.test.ts` the thirteen "returns the named rows in the order given, ignoring …" tests (`query`, `sort`, each filter, `top_k`), "accepts 50 ids and rejects 51".
- **R-3** — `src/fetch.test.ts` "reports the ingest ceiling so the caller can act on it", "marks a body short of the ceiling as whole", "marks a body at the ceiling as truncated", "counts characters, not bytes, so multi-byte bodies are not over-reported", "returns an empty body rather than throwing when the column is absent". `src/fetch.workers.test.ts` "states the source and the ceiling on every response", "flags a row stored at the ingest ceiling".
- **R-4** — `src/fetch.test.ts` the per-type identity fields group. `src/fetch.workers.test.ts` "carries the per-type identity columns the schema holds".
- **R-5** — `src/fetch.workers.test.ts` "returns the live rows and lists the unknown ids", "reports every id as missing when none resolve, rather than erroring", "de-duplicates repeated ids instead of returning the row twice", "drops blank ids rather than reporting them as missing rows", "returns an empty response for an empty id list without issuing a query".
- **R-6** — `src/mcp-stateless-contract.test.ts` "publishes fetch mode as index-derived, truncated, and handle-keyed", `mcp-server/test/search-tool-schema.test.js` "vector_ids description states provenance, ceiling, and partial success", "descriptions state where vector_id is absent and what created_desc orders by" (contract and description). `src/hybrid-search.workers.test.ts` "gives every result and folded row the id that fetch mode takes", the three "collects every surface in time order, without vector_id, when sort is …" tests (scan rows).
- **R-7** — `src/hybrid-search.workers.test.ts` "inlines the live body of the top five docs and the top five wiki pages only", "reads nothing from GitHub and inlines nothing when it is omitted" (GitHub's responses are stand-ins). URL encoding: `src/hybrid-search.workers.test.ts` "reads a doc whose path has #, ?, % and a space from its encoded URL". Token and failures: `src/hybrid-search.workers.test.ts` "reads docs with the Worker's read token and wiki pages with none", "inlines a scanned doc from its own repository", "marks each row it could not read and returns the search", "marks docs, and still reads wiki pages, when no token can be obtained". That a body comes back in production some time after sign-in is checked there.

## Implementation

- [src/fetch.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fetch.ts) — stored-content fetch and row assembly
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — fetch-mode switch and `include_content`
