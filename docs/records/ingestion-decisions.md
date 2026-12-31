# Ingestion decisions

Why the current shape of the webhook, cron, Wiki, embedding and repairs was chosen, and which alternatives were not taken. What must be satisfied is owned by `docs/requirements/`, and parts and contracts by [Ingestion architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## Run budget

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-1 to R-4

- **Split cron into four.** The budget is fresh for each invocation. With one heavy surface per cron, surfaces do not compete for it. An unknown cron expression ends without doing anything, so that adding a line to `wrangler.toml` does not silently bring back "every surface in one invocation".
- **One budget per invocation, shared by all repositories.** Per-repository caps add up past the limit as `POLL_REPOS` grows.
- **The outbound and internal limits are the documented values.** 50 outbound and 1,000 to internal services (rechecked 2026-12-29 in [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests), which also states that each redirect counts). The Paid default is 10,000.
- **Counting Workers AI as outbound was settled by production logs.** The docs do not say on which side Workers AI, Vectorize and Durable Objects fall. In all 8 runs that hit the limit (2026-08-15T03:45Z and 7 runs on 2026-11-30), what was rejected was exactly the 51st of "outbound requests plus Workers AI calls", and Durable Object, Vectorize and D1 calls kept succeeding afterwards.
- **The 50 for D1 is lower than today's documented value.** It was adopted as the documented value at the time. Even then there was no sign of it being enforced: one run finished 62 queries without a rejection. On 2026-12-29 [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) says 1,000 for Free. It was obeyed because, on the issue, release, comment and diff surfaces, a rejected FTS5 write is only logged and never retried. Whether to raise it is not decided yet.
- **Stop short of the limit rather than clean up after hitting it.** Once rejections start they last until the invocation ends, and work cut off midway remains as failures.
- **Shift the order every hour.** In a fixed order the repositories ahead take what they need and the same tail always takes the remainder. The offset is derived from the scheduled time, so nothing has to be stored, no schema is needed, and the same time gives the same order.

## ETag hold

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-5, R-7, R-13

- **One condition for all three surfaces.** Just "do not store it if anything is left over", whatever the reason. Conditions written per surface drift apart. The release surface looked only at its count cap and the docs surface only at its two caps, so both refreshed the ETag after an embed failure, and items marked for retry waited until some unrelated item on the same surface changed.
- **`lastPolledAt` still advances.** A run that held the ETag is still visible as having run.
- **No separate embedding cap in the release and docs loops.** Their count caps (10 each) are below 50, so such a cap would never be reached. An unreachable branch leaves the reader unable to tell whether it, too, owes the ETag hold, which is how the hole above read as an ambiguity.
- **A test asserts that relation.** Count caps do get retuned (the comment fetch cap went from 30 to 10). If raising one past 50 fails the test, that does not mean the new value is wrong. It means the loop needs its embedding cap back, with deferred items included in its ETag-hold condition.

## Issue and PR watermark

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-6, [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) R-2 and R-3

- **How far fetching reached and how far indexing reached are separate.** The former is only an upper bound. The watermark used to be placed where fetching reached, and items leaked at the rate of "fetched minus embedded". Reading oldest first, the budget always runs out at the new end. Measured on 2026-08-03, about 55% of the issues and PRs of the indexed repositories were missing. The gaps were not contiguous number ranges, because the loss follows `updated_at` order and not number order.
- **Placed one second earlier.** GitHub's `since` then includes the boundary item itself.
- **The repair uses the number as its cursor.** Walking the same set by time would bring back the very ordering that caused the leak.
- **The repair ignores a matching body hash.** A row whose FTS5 write failed after a successful embed has a matching hash and would be skipped forever.
- **The cursor does not pass a failed number.** Setting the per-call limit too high then costs one call, not an item, and the result does not depend on how accurately the limit models the budget. Numbers GitHub does not have are exempt, since no attempt will ever ingest them.
- **Rows left with a stale state need their own repair.** Their comparison baseline already matches GitHub, so an ordinary poll never reaches them.
- **The state repair only goes `open` → `closed`.** That is the direction the defect produced. Absence from the list is the grounds for closing, so a truncated list means doing nothing.

## Commit diffs

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-9 and R-10

- **Keep indexing diffs.** Diffs are the judgment history itself, and they hold changes without holding every version of each file. The slots they take from search are recovered by collapsing at display time, not in the index.
- **Bound files as well as commits.** One commit carries up to 300 files, so its cost varies by two orders of magnitude. For a 44-file commit in the last repository of `POLL_REPOS`, all three batches were rejected, and it stalled at the same place every time.
- **The file cap is derived from the number of repositories.** Repositories grow by ordinary commits.
- **Split, never thin out.** Without reading the indexed paths back, every run would re-index the same leading files and never finish. Reading a failed read-back as "nothing yet" would silently start over.
- **Only the dense side decides completion.** Making FTS5 a condition would let an FTS5 outage stop the whole diff surface. The vector has already landed, and the sparse side is evened out by a rebuild.
- **A visible stall over an invisible gap.** A commit that keeps failing stops its phase. The log names the boundary commit, and `/admin/diff-watermark` can move past it.

## Doc deletion

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-12, [Webhook ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.md) R-8

- **Clear each surface independently, the record last.** Deletion candidates are read from the records. When a record was removed while a row survived elsewhere, that row was never picked up again and the deleted doc kept answering searches.
- **Cron's deletions are capped.** If one PR deletes 66 `.md` files, all of them land on one run. A deleted doc's record is gone, so the remainder only shrinks.
- **Push deletions are not.** The event decides their number, not a backlog. Whatever is left, cron picks up.
- **On writes too, an FTS5 failure fails the whole doc or Wiki page.** With the record still at the old version, the next poll retries it.

## Comments

Requirements: [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-8

- **A parent whose fetch failed is passed as well.** Holding on it would let one parent that always fails stop the whole walk. It is read again on the next lap.
- **Drift of the position is accepted.** An updated parent moves to the front, so the parent at the cursor may be read twice. If a passed parent is deleted, one other parent slips to the next lap.

## Wiki

Requirements: [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md)

- **Only `md` and `markdown` are tried as extensions.** Each miss spends one outbound request.
- **`Home` is always added.** It exists but never appears in `_pages`.
- **Link text is the second name.** A slug cannot be turned back into its title: `E. Li+language` has the slug `E.-Li-language` and the file `E.-Li+language.md`.
- **Changes are detected by body hash.** The git blob SHA is not available without speaking the Wiki repository's smart HTTP.
- **Continue from where it stopped.** The implementation that walked from the head each time never reached past about the 20th page, and most of a 77-page Wiki was not indexed.
- **Fetches are counted as HTTP attempts.** Counting pages would let pages with many candidates exceed the cap.
- **For the first page only, candidates outrank the budget.** A check cut off by the budget is not "saw a 404", so the cursor does not move. With a budget smaller than one page's candidates, the same page would be tried forever. The overrun is once per pass, at most 3 requests.
- **A lap completes on returning to its start.** "One call saw every page" can never hold for a Wiki with more pages than the budget, so the "call until `done`" procedure never ended.
- **Observed 404s and failures to observe are counted apart.** Both were reported with the same words, which made 8 existing pages read as missing. The cursor moves on even for a page that could not be observed, so one unreachable page does not stop the walk.
- **An exhausted existence check is not read as "no Wiki".** Not having seen something is no evidence that it is absent.

### Pages that disappeared

- **Candidates are the union of records and FTS5 rows.** A page missing from the records but left in the index is invisible to a diff against the records. Eight renamed pages kept appearing in search for months.
- **Ask the page itself before deleting.** A partial failure, where `_pages` returns fewer pages, cannot be told from a real deletion by comparing sets. The cap of 5 per run only slows it down.
- **Ask raw.** Measured 2026-08-01, the rendered URL of a missing page moves by 302 to the Wiki's front page and answers 200, so absence cannot be seen.
- **Withholding uses only the check budget.** Charged to deletions, the same withheld pages would fill the slots every run, since the candidate order is fixed, and a really deleted page behind them would never be reached.
- **The ratio warning decides nothing.** A ratio cannot tell a large cleanup from a short listing.

## Document full text

Requirements: [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md) R-1 to R-4

- **A table and FTS separate from the prefix index.** Putting full text into the prefix FTS would change the terms and the IDF behind default search.
- **The prefix's generation is counted by a trigger, not by the application.** Default ingestion keeps the same SQL as before 0009. When only the later part of a body changes, an update can leave the prefix body, times and version all the same, and comparing values alone cannot see it.
- **A source whose version alone is old is not left as a conflict.** A source updated while storage was off keeps the previous version on its index row. Treating that as a conflict would mean it could never be prepared. If the original, its hash and the prefix can be confirmed again, the version is corrected and the full text attached.
- **The way back is D1 Time Travel.** In the production check of 2026-10-13, exporting the whole D1 database failed because FTS5 virtual tables are not supported, so no backup file could be made. Time Travel info succeeded and a bookmark was noted. No restore was run, and the recovery procedure is unverified ([the record at the time](https://github.com/Liplus-Project/github-rag-mcp/issues/284#issuecomment-6148402173)). That a database with virtual tables cannot be exported was rechecked in [the D1 docs](https://developers.cloudflare.com/d1/best-practices/import-export-data/) on 2026-12-31.

## Embedding batches

Requirements: [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-5

- **Cost is counted as "count × longest".** The per-call ceiling of `bge-m3` is not documented (the documented 8192 tokens are the maximum of one input); it was taken from rejections (`3030: Max context reached 60678 tokens but model supports only 60000`). All four rejected values divide exactly by their counts (18 × 3371 = 60678, 17 × 3789 = 64413, 20 × 4296 = 85920, 16 × 4296 = 68736). The last two are the same commit sent with different counts, and the per-input value did not change. The endpoint counts every input as if it were as long as the longest.
- **Bounding the sum failed three times.** Whatever unit it is added up in, a sum does not appear in the endpoint's formula.

  | Unit | How it missed |
  |---|---|
  | Estimated tokens (ASCII at 3 characters per token) | A diff patch runs about 1.4 characters per token, so it was about 2.1 times too optimistic. It judged batches of 60678 and 64413 to fit in 30000 |
  | Characters | Characters outside the vocabulary split into UTF-8 bytes, so one Japanese character can become 3 tokens. A batch of at most 60000 characters became 68736 tokens (1.146 per character) |
  | UTF-8 bytes | Not optimistic, but the rejected values did not move by even 1 |

- **One input is measured in bytes.** That is an upper bound, not an estimate. The tokenizer's finest split is a byte, so a token always uses at least one. The extra 3 covers the surrounding `<s>` and `</s>` and the word-boundary mark when it becomes its own token, and is added per input. Added once per batch, it would fall short for batches of many small inputs.
- **The remaining assumption is that NFKC normalization does not add bytes.** It does for Arabic ligatures and CJK square characters, but the ceiling is not passed unless they make up most of an input.
- **No sorting by size.** Grouping similar sizes would reduce calls, but keeping inputs and vectors matched by position would mean handing the permutation back to the caller. It does not help the worst case behind the file cap.
- **No margin.** A bound that cannot be exceeded by construction needs none, and every extra batch adds one Workers AI call and one Vectorize call.
- **An input that alone exceeds the ceiling is still sent.** Dropping it would lose the file from the index.
- **An overrun is not a transient failure.** The same commit is rejected with the same value every time, and the watermark stays stopped.

## Metadata-only changes

Requirements: [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-4

- **If either write fails, the comparison baseline does not advance.** The baseline is the `IssueStore` record itself. A state-only change never brings the body change that the embedding path waits for, so advancing the baseline would make the miss permanent.
- **Dense and sparse are written independently.** A row without a vector still gets its sparse state corrected.
