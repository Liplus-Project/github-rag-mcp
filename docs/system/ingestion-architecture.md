# Ingestion architecture

How a change on GitHub reaches the index, and which part does what. What must be satisfied is owned by [Webhook ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.md), [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md), [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md), [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) and [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md); the reasons are in [Ingestion decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.md). The constants in code are authoritative; the values here are those of 2026-12-29 (v0.12.11).

## Paths

```text
webhook (issues, pull_request, release, push, issue_comment,
         pull_request_review, pull_request_review_comment)
   +- source IP -> signature -> per-event handling -+
cron  :00 issues / PRs -> releases -> docs          |
      :15 comments and reviews                      +- src/pipeline/ -+- Workers AI (embedding)
      :30 commit diffs                              |                 +- Vectorize
      :45 Wiki                                      |                 +- D1 (search_docs, doc_edges)
POST /admin/backfill-*  ----------------------------+                 +- IssueStore (records, watermarks)
```

- The webhook is the fast path and cron is the converging one. When both process the same item, the vector ID and primary key are the same, so it is overwritten rather than duplicated.
- One `push` updates both docs and diffs. One commit × N files becomes N vectors.
- The Wiki has neither a REST API nor webhooks; only the `:45` cron and `/admin/backfill-wiki` handle it.

## Cron dispatch

`handleScheduled` looks `controller.cron` up in a table (`CRON_DISPATCH`). An expression without an entry is logged and ends the run before any other check or request. An empty `POLL_REPOS` and a missing read credential are also logged and end the run.

The three crons other than the Wiki's obtain the App token once before walking the repositories. If they cannot, the run ends with that one request. The Wiki cron does not read the GitHub API and does not wait for a token.

`rotateReposForRun` decides the walking order from `scheduledTime`. An error on one surface is logged and does not stop the surfaces or repositories behind it.

## Run budget

There is one `RunBudget` (`src/run-budget.ts`) per invocation.

| Kind | Limit (`INVOCATION_LIMITS`) | Reserve (`INVOCATION_RESERVE`) | What is counted |
|---|---|---|---|
| external | 50 | 3 | Outbound `fetch` (GitHub API, `github.com`, `raw.githubusercontent.com`, the App token), each redirect, Workers AI calls |
| internal | 1,000 | 20 | Durable Object requests, Vectorize calls, D1 queries |
| d1 | 50 | 2 | D1 queries. A `batch()` is 1. Also counted as internal |

- Work starts only if its worst-case `Cost` fits in what is left minus the reserve (`fits`).
- Actual spending is counted where the call is made: requests by `budget.fetch`, everything else by the bindings wrapped by `meter(env)` and `meterStore`.
- On `Too many subrequests`, `exhausted` is set and nothing further starts.

Worst-case costs (external / internal / d1):

| Unit | Cost | Unit | Cost |
|---|---|---|---|
| Fetching a list | 1 / 2 / 0 | Embedding one comment | 1 / 3 / 1 |
| One issue or PR | 1 / 4 / 2 | Fetching one parent's comments | 2 / 4 / 1 |
| One release | 1 / 3 / 1 | One commit's diff (up to its first batch) | 2 / 3 / 1 |
| One doc | 2 / 2 / 1 | One Wiki page | 2 / 2 / 3 |
| One doc deletion | 0 / 2 / 1 | Starting a Wiki pass (existence check, listing, first page) | 7 / 5 / 4 |
| First Wiki page (every candidate tried) | 5 / 2 / 3 | Removing one Wiki page | 2 / 2 / 3 |

## Per-repository caps

Separate from the run budget, these keep one repository from using up the run.

| Surface | Cap per repository per run |
|---|---|
| Issues / PRs | 2 pages × 100 fetched, 50 embedded (`MAX_EMBEDDINGS_PER_RUN`) |
| Releases | 10 written |
| Docs | 10 fetched, 5 deleted |
| Comments | 20 parents listed, 10 of them fetched, 30 embedded |
| Commit diffs | In each of the forward and backward phases, 5 commits and `diffFileBudgetPerPhase` files |
| Wiki | 20 fetches (counted as HTTP attempts), 30 embedded, 5 deleted, 15 pages checked before deletion |

`diffFileBudgetPerPhase(repositories)` is `max(5, floor((floor(900 / (repositories × 2)) − 20) / 3))`. 900 is 90% of the internal limit, 20 covers what does not depend on files (commit fetches, listing), and 3 is the worst-case internal calls of one file (the FTS5 row, the structured-store row, its share of the batch). With 7 repositories it is 14 files. Within that cap, the D1 queries left bound the files further and the external requests left bound the batches (`maxBatches`).

The docs' `removed` counts attempted removals, and doubles as the budget count in the decision to hold the ETag. The `deleted` in the push webhook's response counts docs gone from all three surfaces. The two count different things.

## Watermark rows

`IssueStore`'s `watermarks` has three columns, `(repo, last_polled_at, etag)`, and each surface uses its own name in the `repo` column. The meaning of `etag` differs by surface.

| `repo` column | `last_polled_at` | `etag` |
|---|---|---|
| `{repo}` | Issue / PR watermark | The list's ETag |
| `releases:{repo}` | Last read time | The list's ETag |
| `docs:{repo}` | Last read time | The tree's ETag |
| `comments:{repo}` | Last read time | Position in the parent list (the cursor to continue from) |
| `diffs:{repo}` | Forward-phase watermark | Unused |
| `diffs_backfill:{repo}` | Date of the commit the backward phase sits on | That commit's SHA, prefixed with `done:` once the history is exhausted |
| `wiki:{repo}` | Last walk time | Slug of the last page tried (cursor) |
| `wiki-lap:{repo}` | Time the lap started | Slug the lap started after |

Nothing reads or writes `reviews:{repo}` and `review_comments:{repo}` today; only the clearing paths (`/admin/reset-hashes`, `/admin/purge-repo`) name them.

To hold an ETag, releases and docs keep the previously stored one, while issues / PRs store an empty one. If sending the stored ETag returned 200, the surface already differs from it, so the next request returns 200 either way. The release list is read in full each time and needs no watermark, so the hold is the only thing that picks up its leftovers. Comments issue no conditional request, and the Wiki's `etag` is not an HTTP ETag, so both are outside this rule.

## Commit diffs

- The forward phase lists `(watermark, start time]` with 100 entries per page and ingests from the old end. GitHub only returns newest first, so a full page means the old end is not visible.
- The backward phase passes the previous date as `until` and walks back from the new end. GitHub's `until` includes the commit at that time, so its SHA is remembered and skipped.
- A commit counts as done when its detail fetch succeeded, `processAndUpsertCommitDiff` reported `failed` 0, and no file is left. Embedding and Vectorize failures come back as return values, not exceptions.
- Only the dense side is judged. A failed FTS5 row or structured-store row is logged and does not count the commit as failed.
- A partly indexed commit reads its indexed paths back through `GET /diffs` and continues. Only a commit whose files exceed the files or batches left pays for the read-back.
- Writes are idempotent on `(repo, commit_sha, file_path)`, so overlap between the webhook and both phases is harmless.

## Wiki

1. Check existence through `{repo}.wiki.git/info/refs`.
2. Take slugs and link text from the HTML of `/{repo}/wiki/_pages`.
3. Take bodies from `raw.githubusercontent.com/wiki/{repo}/{name}.{ext}`.

The walking position, the lap's start and the embedding baseline follow R-5, R-7 and R-4 of [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md); the position and the start sit in the two rows above, without an added table. The start is resolved by slug order rather than by number, so pages added or removed mid-lap do not shift it. A withheld deletion damages nothing and is done by a later run. `orphansDeferred` in the result counts candidates the run never got to look at, not those past the deletion cap.

Each call of `/admin/backfill-wiki` is its own invocation and has its own run budget. One lap takes about `ceil(pages / limit)` calls.

## Document full text

Two paths write the full text of docs and Wiki pages ([Storage architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.md) "Document full text"). What must be satisfied is in [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md).

**Ingestion with storage on** (`DOC_SPARSE_CONTEXT_ENABLED = "true"`)

- The prefix row and the full-text row are written in one D1 batch, and the version in `IssueStore`'s record advances after it succeeds. Failures are picked up as in the doc and Wiki rows of "How failures are left behind" below.
- A source over a limit, or one whose original is not valid UTF-8, is not a failure. It counts as processed and the record's version advances.
- Doc cron uses the tree's blob SHA as the version and confirms that the original fetched from the Git Blob API hashes to it. Push computes the blob SHA from the original bytes read through the contents API. Wiki uses the SHA-256 of the body with invalid bytes replaced.
- The prefix of a doc is built from the body without the BOM at its start, and the full text from the original with it. The operator's preparation below does the same.
- With storage off, neither the full-text row nor `search_docs.source_version` is written. When a prepared source is updated, only the record's version advances and `source_version` keeps the previous one.

**The operator's preparation** (`POST /admin/backfill-doc-sparse`)

1. Read `search_docs` rows in rowid order and confirm that each row's update time matches the `IssueStore` record.
2. Fetch the original the record's version points to: docs from the Git Blob API, Wiki pages from raw with the recorded extension. Cron's ETag and "unchanged" checks are not involved. Only the current Wiki body can be fetched, so a past version cannot be recovered.
3. Confirm that the original's hash matches the record's version and that the prefix built from it matches the stored one, then read the record again.
4. A plan only checks that the prefix is still as it was read, and writes nothing. Apply writes on the condition that version, body, type, repository, path, update time, index time and `source_revision` are all still as read (compare-and-swap).

A source where any of these does not match is reported as a conflict. When only `search_docs.source_version` is behind the record (an old row with an empty version included), it is not a conflict: apply corrects the version, and writes the full text in the same batch only if that `UPDATE` took effect on one row. Correcting the version adds 1 to `source_revision` and drops the previous full text, and the new one is tied to the generation after the increment. If the race is lost both write 0 rows, and if the batch fails both are rolled back.

Originals are read with a cap: Wiki pages up to the remaining byte budget; docs up to remaining budget × 1.4 + 4096 bytes of JSON response (base64 and its envelope), compared with the remaining budget again after decoding. Ingestion with storage on has no cap on fetching; only the storage limits apply.

## Embedding batches

`src/pipeline/embedding.ts` splits a commit's files into batches.

- A batch costs "its input count × the longest input in it". One input's length is its UTF-8 bytes plus `TOKEN_OVERHEAD_PER_INPUT` (3). The ceiling is `WORKERS_AI_BATCH_CONTEXT_LIMIT` (60000), and exactly the ceiling is allowed.
- One input is cut at `MAX_EMBEDDING_INPUT_CHARS` (8000 characters), at most 24,000 bytes. 2 × 24,003 = 48,006 fits, so a batch holds at least 2 files. The estimate of 3 per file rests on this floor.
- Inputs keep the order given. The caller slices its file and metadata arrays on the returned boundaries and matches vectors by position.
- One batch uses one Workers AI call and one `VECTORIZE.upsert`.

## How failures are left behind

| What happened | What is left | What picks it up |
|---|---|---|
| Embedding failed for an issue / PR, release or comment | The record's body hash is empty | The watermark or the ETag hold; for comments, the next lap |
| A release deferred by its count cap | The record is stored with an empty body hash | The hold on the list's ETag |
| Work deferred by the run budget | Nothing is written | The watermark, ETag or cursor does not advance |
| Embedding or Vectorize failed for a diff | That file has no record | The watermark stays before the commit |
| Embedding or FTS5 failed for a doc | The record's blob SHA does not advance | The hold on the tree's ETag |
| Embedding or FTS5 failed for a Wiki page | The record's body hash does not advance | The next lap |
| FTS5 failed for an issue / PR, release, comment or diff | The vector and record exist, the FTS5 row does not | Nothing automatic. For issues / PRs, `/admin/backfill-issue-index` |
| A metadata-only update failed | The record stays old | The next poll or delivery |
| Part of a deletion failed | The record is kept | Docs and Wiki: the next run. Webhook deletions answer 503 and complete when the same delivery is sent again |

Issues, releases and comments that disappeared from GitHub are removed from the index only by the webhook's deletion deliveries. Cron does not look for missing items of these three kinds.

## Repairing gaps

The endpoints of [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) run as invocations separate from cron, and not all of them use the same run budget. The search for missing issues / PRs uses the fact that issue numbers are dense from 1 to the maximum, and takes the number as its cursor. The state repair rewrites the dense side with its existing values and only `state` replaced, without embedding.
