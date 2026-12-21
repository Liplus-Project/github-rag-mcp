# Scheduled ingestion (cron)

## Purpose

Make the index converge on GitHub state after missed webhooks, for newly added repositories' history, and after transient failures — without the ingestion stalling on Cloudflare Workers per-invocation limits and without losing items.

## Requirements

- **R-1 Schedule** — Four hourly crons split the surfaces: `0 * * * *` issues / PRs, releases and docs; `15 * * * *` comments; `30 * * * *` commit diffs; `45 * * * *` the Wiki ([Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md)). Every cron covers every repository in `POLL_REPOS`. An unknown cron expression does nothing and is logged.
- **R-2 Run budget** — One invocation holds one budget, shared across every repository and surface it walks. The limits are Workers Free's: 50 outbound requests (GitHub, Workers AI, App token requests; each redirect counts), 1,000 internal calls (Durable Object, Vectorize, D1), and 50 D1 queries (a `batch()` counts as one). A unit of work (one issue, release, doc, comment, commit, Wiki page or deletion) starts only when its worst-case cost fits what remains (minus a small reserve). Once the platform rejects a request, nothing further starts in that run.
- **R-3 Deferral does not advance state** — Work the budget deferred does not advance any watermark, ETag or cursor. A repository the budget cannot fund is not called at all, and no state is written for it.
- **R-4 Rotating order** — Every cron walks `POLL_REPOS` starting one position later each hour, so each of N repositories leads once every N hours. The offset is derived from the cron's scheduled time; nothing is stored.
- **R-5 ETag hold** — The three surfaces that use conditional requests (issue / PR list, release list, the docs repository tree) do not store the ETag they received if any item failed to reach the index in that run, for whatever reason (count cap, run budget, embed failure, outstanding deletions). `lastPolledAt` still advances.
- **R-6 Issues / PRs** — Read `(lastPolledAt, start time]` in ascending `updated_at`; fetch at most 200 and embed at most 50 per run. The watermark never passes the oldest item that did not reach the index in that run (deferred by the embedding cap or run budget, or failed to embed); it is placed one second before that item, and never below the watermark the run started from.
- **R-7 Releases** — Read the whole release list with one conditional request and write at most 10 per repository per run. A release whose content is unchanged does not count toward the 10. Releases deferred and releases that failed to embed are processed again on the next run.
- **R-8 Comments** — Read comments from the repository's parent issues / PRs, newest-updated first, with per-repository per-run caps on parents fetched and comments embedded. Each run continues from a cursor saved by the previous run, and the cursor moves only past parents whose fetches all ran. When the list is read through, the next run starts again from the newest parent.
- **R-9 Commit diffs** — Two phases. The forward phase ingests commits in `(lastPolledAt, start time]` oldest first; the backward phase walks history back from the oldest unprocessed date. The backward phase stores the commit its watermark sits on and does not ingest it again; once the history is exhausted it lists nothing more. Each phase has, per repository per run, a cap of 5 commits and a file cap (90% of the internal-call limit divided by repository count × 2, converted at 3 calls per file; at least 5).
- **R-10 Diff splitting and watermark** — A commit over the file cap is indexed from its leading files and the rest is left for later runs; the next run reads the already-indexed paths back from the structured store and continues. The read-back happens only when the commit's files exceed what remains, and a failed read-back counts as a failed commit. In both phases the watermark never passes a commit whose ingestion is incomplete (fetch or embed failure, files remaining, carried over by a cap). A run whose commit-list call fails does not move the watermark. In the forward phase, a full page (100) halves the window end and re-lists, up to 8 times; if it still does not fit, the watermark is held and logged.
- **R-11 Docs** — `.md` docs are read through a conditional request on the repository tree, and docs whose blob SHA moved are re-indexed, at most 10 per repository per run.
- **R-12 Doc deletion** — Docs gone from the tree are torn down on Vectorize, D1 FTS5 and the structured store independently, and the structured-store record is removed only once the other two surfaces are gone. At most 5 deletions per repository per run; the rest are removed by later runs.
- **R-13 Count caps versus the embedding cap** — The per-run count caps on releases and docs do not exceed the issue / PR embedding cap of 50.

## Scope

- Deployments with repositories listed in `POLL_REPOS` and a Worker GitHub read credential ([Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md)).
- The budget values are Workers Free's; a plan change is made by changing the limit constants.
- An item that fails permanently holds its watermark. The position is logged and can be stepped over with [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md).

## Pass conditions

- **R-1** — Each of the four cron expressions processes only its own surfaces. An unknown expression writes nothing.
- **R-2** — Work starts up to each limit minus the reserve, and no further. After a rejection nothing starts. An ordinary network error is counted but does not stop later work. A redirect counts as two requests; a cached App token is not counted.
  - On failure: even in a run that exhausts the budget, no repository records a failure (it is deferred under R-3).
- **R-3** — No state is written for a repository the run did not reach. Deferred issues, releases, docs and diffs do not advance.
- **R-4** — Even when each run has budget for one repository's work only, every repository is reached within one rotation.
- **R-5** — After a run that left items behind, the next conditional request is not answered 304 and the remaining items are processed. After a run where everything landed, the fresh ETag is stored, and an unchanged list ends with 304 and no processing.
- **R-6** — A burst of updates larger than the embedding cap lands across runs without skipping any item. An item that failed to embed holds the watermark before it and falls in the next run's window.
- **R-7** — A release that failed to embed and releases deferred by the count cap are processed on the next run. A release behind 10 unchanged ones is processed in the same run.
- **R-8** — Parents that need more than one run's fetches are all reached within two runs.
- **R-9** — More commits than one run's cap land across runs without skipping. Adding repositories shrinks the per-phase file cap, which never reaches zero. The backward phase has its own cap rather than the forward phase's leftovers. Over two runs on a history ending at a root commit, that commit's detail is fetched once.
- **R-10** — A commit over the file cap completes across runs, and on the intermediate runs the watermark stays before that commit. The last run reports nothing left. A commit whose read-back failed is treated as unfinished.
- **R-11** — Only docs whose tree blob SHA moved are re-indexed, and a doc that failed to embed is detected again on the next run.
- **R-12** — Only docs gone from the tree are removed, from all three surfaces. When the Vectorize delete fails the FTS5 row is still removed; when another surface remains the record is kept and the next run finishes the job. More than 5 deletions are drained by later runs.
- **R-13** — Raising a count-cap constant above 50 fails CI.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/poller.test.ts` "reads the list the cron dispatch walks" (reading `POLL_REPOS`). Per-expression dispatch: none.
- **R-2** — `src/run-budget.test.ts` "admits work up to the limit minus the reserve, on each class", "admits nothing once the platform has rejected a request", "keeps admitting after an ordinary network error, which still counts", "counts a redirected response as two requests", "counts the App token request, and not a cached token", "counts bindings by class, and a D1 batch as one query", "uses most of the outbound limit when there is work for it". `src/run-budget.workers.test.ts` "passes D1 queries and batches through, counting each once", "passes Durable Object requests through, counting each once".
- **R-3** — `src/run-budget.test.ts` "writes no state for a repo it did not reach", "pins the issue watermark before the first deferred issue and holds the ETag", "holds the releases and docs ETag when the run budget cut them short", "holds the diff watermark on the commit the run budget split".
- **R-4** — `src/run-budget.test.ts` "reaches every repo within one rotation although each run has work for one only". `src/poller-wiki.test.ts` "rotates the run order by tick without changing the list".
- **R-5** — `src/poller.test.ts` "withholds the ETag while work is left behind, so the retry is not answered 304", "advances to the poll start time and stores the ETag once everything landed", "returns early on 304 without touching the pipeline". Docs: `src/poller-docs.test.ts` "holds the prior ETag when a doc failed to embed" and others (R-11, R-12).
- **R-6** — `src/poller.test.ts` the nextIssueWatermark group ("takes the fetch bound when every item was ingested", "pins just before the first uningested item", "pins on an initial sync, where there is no watermark yet", "never regresses below the watermark it started from", "holds the watermark when the boundary item carries no usable timestamp"), "keeps items the embedding budget deferred inside the next run's window", "pins the watermark before an item whose embed failed", "drains a backlog larger than the budget across runs without skipping".
- **R-7** — `src/poller.test.ts` "holds the prior ETag when a release failed to embed", "reprocesses the failed release on the next run, which is what the hold buys", "stores the fresh ETag when every release landed", "still holds the ETag when the upsert cap deferred releases", "processes the release behind ten unchanged ones in the same run".
- **R-8** — `src/poller.test.ts` "reaches every parent over two runs when they need more than one run's fetches", "starts the next lap from the newest parent once the list is read through".
- **R-9** — `src/poller.test.ts` "drains a burst larger than the per-run cap across runs without skipping", the diffFileBudgetPerPhase group ("shares the internal limit out over every phase", "charges a file no less than the batch axis costs it", "shrinks the per-phase budget as repos are appended", "never returns a budget of zero, however long the repo list"), "gives the backfill phase its own budget rather than the forward phase's leftovers", "fetches the root commit's detail once over two runs", "skips the commit the watermark sits on instead of ingesting it again", "does not mark the walk done while a commit on a short page is not ingested".
- **R-10** — `src/poller.test.ts` "bounds one commit's files per run and finishes it over successive runs", "holds the watermark on the run that only partly indexed the commit", "defers the commits after the one that spent the budget", "spends no resume query on a commit that fits the budget", "treats a failed resume query as an unfinished commit", "keeps a failed commit inside the next run's window", "treats a non-throwing pipeline failure (embed / Vectorize / D1) as unfinished", "holds the watermark when the commit list call fails", the nextForwardDiffWatermark and nextBackfillDiffWatermark groups, "does not step over a failed commit". Window halving: none.
- **R-11** — `src/poller-docs.test.ts` "holds the prior ETag when a doc failed to embed", "holds the prior ETag when the content fetch threw", "re-detects the failed doc on the next run, which is what the hold buys", "advances the ETag when every changed doc embedded cleanly".
- **R-12** — `src/poller-docs.test.ts` "reaps only the doc absent from the tree, on all three surfaces", "keeps tearing down the FTS5 row when Vectorize fails", "keeps the store record when another surface failed to delete", "retries a half-deleted doc on the next run until every surface is gone", "leaves the reap alone when nothing was deleted", "caps deletions per run and drains the rest on later runs", "holds the tree ETag back while deletions are outstanding", "advances the tree ETag when the reap finished inside its budget".
- **R-13** — `src/poller.test.ts` "keeps both fan-out caps below the embedding budget".

## Implementation

- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — dispatch by cron expression, per-surface ingestion, watermark and ETag handling, rotation
- [src/run-budget.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/run-budget.ts) — run budget and limit values
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — watermark and record storage
- [wrangler.toml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/wrangler.toml) — cron triggers
