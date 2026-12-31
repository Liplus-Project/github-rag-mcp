# Index repair (admin endpoints)

## Purpose

Let an operator or AI measure, per repository, the index gaps, stale rows and pre-migration leftovers that ordinary ingestion cannot reach, and fix them through repeated bounded calls.

## Requirements

- **R-1 Authentication** — Every admin endpoint is a `POST` and runs only when the `ADMIN_TOKEN` header exactly equals the Worker secret `ADMIN_TOKEN`; otherwise, and while the secret is unset or empty, 401. The `GITHUB_TOKEN` header and bearer credentials are not accepted as authentication. Endpoints that target a repository require `repo=owner/repo` and answer 400 without it.
- **R-2 Ingesting missing issues / PRs** — `POST /admin/backfill-issue-index` ingests the numbers in 1..highest issue number that have no issue / PR row in the index, bypassing the body-hash skip. Numbers GitHub no longer has (404) are counted without retry. Each call is capped at 15 by default (max 20) and returns the next `cursor`. The `cursor` never passes the first number that failed to ingest, except numbers GitHub no longer has. `dry_run=true` measures the gap without fetching or writing.
- **R-3 Repairing stale state** — `POST /admin/backfill-issue-state` reads GitHub's `state=open` list across all pages and sets indexed `open` rows absent from it to `closed` on both the dense and the sparse side, without re-embedding. The repair is one-way, `open` → `closed`. If the listing is truncated (hits the page cap), it does nothing and aborts. Each call is capped at 200 by default (max 1000) and returns the next `cursor`. A row whose dense write fails keeps its sparse side `open` so a rerun picks it up. `dry_run=true` reports counts only.
- **R-4 Purging pre-migration vectors** — `POST /admin/purge-legacy-vectors` rebuilds old-format doc vector IDs (`{repo}#doc-{path}`) from the `.md` files in the repository tree and the `paths` given in the body, and deletes them, without re-embedding. IDs over 64 bytes are not sent. Each call is capped at 500 by default (max 2000) and returns the next `cursor`. At most 100 IDs, the limit Vectorize accepts, are sent at once. A truncated tree listing is reported. `dry_run=true` reports the same candidate count without deleting.
- **R-5 Moving the diff watermark** — `POST /admin/diff-watermark?repo=…&since=…[&phase=forward|backfill]` sets the given phase's diff watermark to `since`. A missing or unparsable `since` answers 400.
- **R-6 Re-indexing from scratch** — `POST /admin/reset-hashes` removes the repository's FTS5 rows of every type and clears the change-detection state of all those types: the body hashes of issues / PRs, releases, comments and reviews, the doc and diff records, the Wiki content hashes, and every watermark and cursor. Later crons re-embed everything, within their per-run caps.
- **R-7 Repairing source identities** — `POST /admin/backfill-source-identities` fills in comment / review identities on index rows from the event IDs already in the structured store, in bounded pages, with no GitHub re-fetch or embedding. On failure the cursor does not move.
- **R-8 Removing a repository name no longer used** — `POST /admin/purge-repo` removes everything under the given name: vectors, full-text rows, relation edges (from that name, and to the removed rows), and the structured store's records and watermarks. Search usage history stays. A name in `POLL_REPOS` is refused with 409. Each call removes at most 500 rows (default and maximum); call it until `done`. Vectors are deleted in batches of at most 100 IDs, the limit Vectorize accepts at once, and the rows are removed only after all of that call's vectors are gone. If a batch fails partway, the rows and records stay, and calling again continues from them. `dry_run=true` only reports counts.

Admin endpoints for other surfaces are on their own pages: `/admin/backfill-wiki` ([Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md)), `/admin/backfill-fts-segments` ([Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md)), `/admin/backfill-edges` ([Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md)), `/admin/backfill-doc-sparse` and `/admin/doc-sparse-stats` ([Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md)).

## Scope

- Deployments with `ADMIN_TOKEN` set as a Worker secret. GitHub reads use the token of [Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md).
- Called by people or AI, not by cron. On a permanently failing number the `cursor` does not move, so the caller steps over it by passing a `cursor`.

## Pass conditions

- **R-1** — With no token, an empty one or one that does not match (a prefix, extra characters, another case or the Worker's `GITHUB_TOKEN` included), with a token in the `GITHUB_TOKEN` header or as a bearer credential, and while the Worker's own token is unset or empty, every admin endpoint answers 401 and touches neither the stores nor the network. `GET` does not run it even with the token. Endpoints that require `repo` answer 400 without it.
- **R-2** — Only numbers without an index row are ingested; when the index covers every number, nothing is written. Numbers GitHub does not have are counted without calling the pipeline, and non-404 errors surface instead of counting as absent. Stopping at the cap returns the `cursor` it stopped at, and feeding it back drains the whole gap. The `cursor` stays one below a failed number, and `done` is not reported while a candidate is left. `dry_run` neither fetches nor writes.
- **R-3** — Only rows GitHub no longer lists as open are closed, and a second pass does nothing. It does not answer from a truncated listing, and a GitHub error is not treated as an empty list. Vectorize reads are batched and never send more IDs than allowed. A row with no vector is counted without blocking the sparse repair.
- **R-4** — Only old IDs rebuilt from the tree's `.md` files are deleted, and they never collide with current IDs. Explicit paths come first, and a path in both is handled once. `dry_run` counts the same candidates the real run would delete. Stopping at the cap returns a `cursor`, and feeding it back deletes the rest. Deletes are batched, never with more than 100 IDs at once. After a batch fails partway, calling again with the same `cursor` deletes everything in that range.
- **R-5** — Only the given phase's watermark moves to the time of `since` (UTC); the other stays. Without `phase` it is `forward`. A missing, empty or unparsable `since`, or an unknown `phase`, answers 400 and moves neither.
- **R-6** — The given repository's issue / release body hashes, doc and diff records, Wiki content hashes, watermarks and cursors, and FTS5 rows are gone, and other repositories' remain. The Wiki page records themselves stay. An unchanged Wiki page, and a commit diff whose backward walk had finished, are indexed again by later crons.
- **R-7** — Identities of unchanged old rows are filled in, and re-running gives the same result.
- **R-8** — Repeated bounded calls remove the given name from all four stores and leave a repository with a similar name unchanged. Deletes never send more than 100 IDs at once, and a call covering more rows than that still finishes. When the vector delete fails, partway through the batches included, no row or record changes, and calling again removes them. A polled name (in another letter case too) and out-of-range arguments remove nothing. `dry_run` returns counts only.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/admin.workers.test.ts` "admin endpoint authentication". Its endpoint list is checked against `src/index.ts`, so a new endpoint left out of it fails the test.
- **R-2** — `src/backfill-issue-index.test.ts`, every test.
- **R-3** — `src/backfill-issue-state.test.ts`, every test. `src/backfill-issue-state.workers.test.ts`, every test.
- **R-4** — `src/purge-legacy.test.ts`, every test.
- **R-5** — `src/admin.workers.test.ts` "/admin/diff-watermark". In operation, observable through the response's `watermarkKey` and `lastPolledAt`.
- **R-6** — `src/admin.workers.test.ts` "/admin/reset-hashes", through to the re-embedding by the cron for the Wiki and diffs. The other types are checked up to the clearing; that a missing hash or record is ingested is covered by the tests of [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md).
- **R-7** — `src/memory-e2e.workers.test.ts` "bounded historical ID backfill repairs unchanged stored events atomically and idempotently", "event IDs repair unchanged legacy rows without embeddings, and versions/events never alias".
- **R-8** — `src/purge-repo.workers.test.ts`, every test.

## Implementation

- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — admin endpoint authentication and routing
- [src/backfill-issue-index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-issue-index.ts) — ingesting missing issues / PRs
- [src/backfill-issue-state.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-issue-state.ts) — state repair
- [src/purge-legacy.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/purge-legacy.ts) — pre-migration vector purge
- [src/purge-repo.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/purge-repo.ts) — removing a repository name no longer used
- [src/vector-delete.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/vector-delete.ts) — vector deletes in batches, and the limit per batch
- [src/pipeline/legacy-vector-id.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/legacy-vector-id.ts) — old-format vector IDs
- [src/backfill-source-identities.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-source-identities.ts) — source identity repair
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — clearing watermarks and hashes
