# Wiki ingestion

## Purpose

Index GitHub Wiki pages, which have neither an API nor webhooks; reach every page however deep the Wiki is; remove pages that are gone from the index, and never remove pages that still exist.

## Requirements

- **R-1 Wiki detection** — For each repository, request `https://github.com/{repo}.wiki.git/info/refs?service=git-upload-pack`: 200 means a Wiki exists, 404 means none and the repository is skipped. When this request fails on invocation-limit exhaustion, it is not read as "no Wiki".
- **R-2 Page enumeration** — List page slugs from `/{repo}/wiki/_pages`. Special pages such as `_pages`, `_history` and `_new` are excluded, and `Home`, which the listing omits, is always added. The link's display text is kept as a second filename candidate.
- **R-3 Body fetch** — Fetch each page body from `https://raw.githubusercontent.com/wiki/{repo}/{name}.{ext}`, trying the display-text name before the slug and extensions in the order `md`, `markdown`. An extension that hit once is tried first next time.
- **R-4 Change detection** — Record the SHA-256 of the body and re-embed only pages whose hash changed.
- **R-5 Reaching every page** — Fetches per repository per run are capped at 20, counted in HTTP attempts. The last page attempted is saved as a cursor and the next run continues after it; past the end of the listing the walk wraps to the head. Every page is reached within `ceil(pages / 20)` runs. Embeddings are capped at 30 per run.
- **R-6 First page of a pass** — Until the pass has attempted any page, the candidate list takes priority over the budget and is tried to the end. If every candidate is 404, the page counts as failed and the cursor advances. From the second page on, the budget cuts strictly, and a cut page is carried to the next pass without advancing the cursor.
- **R-7 Lap completion** — The page after which the current lap started is saved. When the cursor comes back around, `wrapped: true` is returned and the next lap starts. An explicit `cursor` starts a new lap from there.
- **R-8 Orphan removal** — Pages absent from the current listing are collected as candidates from both the structured store and the FTS5 rows, and torn down on Vectorize, D1 FTS5, relationship edges and the structured store independently. The structured-store record is kept when the delete on any of the other three surfaces fails, and retried next run. A run whose listing could not be read removes nothing.
- **R-9 Existence probe before removal** — For each candidate, request the body location with every extension, and remove the page only when 404 is observed for all of them. On 200, a network error or any other status, the page is withheld and reported in `orphansWithheld`. Per repository per run, removals are capped at 5 and probes at 15; a withheld candidate does not consume the removal cap. The whole candidate list is walked until either cap runs out. A run in which candidates reach half the indexed page count only logs a warning.
- **R-10 Run-wide budget** — A repository whose existence probe, listing and first page's candidates cannot be funded is not started, and its cursor stays where the previous run left it ([Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-2, R-3). The walk stops before the first page that no longer fits. On detecting invocation-limit exhaustion, the run ends: the cursor of the page in progress does not move, removal is skipped, and remaining repositories are not touched.
- **R-11 Unobserved failures** — A page whose candidates all returned 404 counts as `failed`; a page whose fetch threw counts as `inconclusive`. The cursor advances on `inconclusive` as well.
- **R-12 On-demand ingestion** — `POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG]` runs the same pass immediately with a budget of `limit` (1–40, default 20), sharing the cursor with cron. `cursor=` (empty) restarts from the head of the listing.

## Scope

- Repositories in `POLL_REPOS` that have a Wiki, handled only by the `45 * * * *` cron and the admin endpoint.
- Wiki fetches do not use the GitHub API, so no GitHub App token is needed.
- When a page stored under its display-text filename drops out of the listing, the pre-removal probe against its slug can return 404; this residual gap is accepted.

## Pass conditions

- **R-1** — The first request asks the `.wiki.git` endpoint, and a 200 leads on to the pages. A repository without a Wiki fetches nothing more, and its indexed rows and cursor stay. After an exhaustion failure, the state of a repository with a Wiki is not cleared.
- **R-2** — No fetch is spent on `_`-prefixed UI links, and `Home` is indexed. A page whose slug lost a character is indexed under its display-text name.
- **R-3** — Even when every page needs its second candidate, fetches stay within the budget.
- **R-4** — A page with an unchanged body is not re-embedded.
- **R-5** — In a Wiki with more pages than the budget, successive runs reach every page. The walk continues after the saved cursor and wraps to the head when the cursor is past the last page.
- **R-6** — When the budget is smaller than the first page's candidate list, the cursor still advances. When every candidate is 404, one failure is recorded. From the second page on, the budget is not exceeded.
- **R-7** — In a Wiki with more pages than the budget, successive passes complete a lap and `done` is returned. Lap completion is decided by the saved lap start, so a pass that does not reach the page before it returns `wrapped: false`. An explicit cursor opens a new lap.
- **R-8** — A page left only in the index, not in the store, is removed. When the Vectorize delete throws, the D1 rows are still removed. A run whose listing could not be read removes nothing.
- **R-9** — A live page dropped from a short listing is not removed, while a genuinely deleted page is removed in the same run. A deleted page behind a run of withheld candidates is still reached. When the probe cannot conclude, nothing is removed. The warning appears in a run whose candidates are exactly half and not below half, and deletion proceeds the same either way.
- **R-10** — In a production-like six-repository run, no repository records a failure. A repository that cannot be funded is deferred and leads on a later run. An exhaustion report stops the whole run, and the cursor stays on the interrupted page.
- **R-11** — A page that could not be fetched because of exhaustion counts as `inconclusive`, not `failed`. A page with all-404 observed counts as `failed`.
- **R-12** — `limit` defaults to 20, and 1 and 40 stop at that count. Values out of range or not an integer answer 400 without a request. The cursor carries over between this endpoint and the cron in both directions; a given `cursor` starts after it, and an empty one at the head. Repeated calls index every page and end with `done: true`. A pass that embeds may stop before `limit`, on the run-wide budget (R-10).

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/poller-wiki.test.ts` "asks the wiki's git endpoint first, and goes on to the pages when it answers 200", "requests nothing more and removes nothing when the repository has no wiki", "does not read subrequest exhaustion on the probe as a repository without a wiki".
- **R-2** — `src/poller-wiki.test.ts` "never spends a fetch on GitHub's underscore UI links", "indexes Home even though _pages omits it", "indexes a page whose slug lost a character to routing".
- **R-3** — `src/poller-wiki.test.ts` "holds the fetch budget even when every page needs a second candidate".
- **R-4** — `src/poller-wiki.test.ts` "skips a page whose content hash is unchanged".
- **R-5** — `src/poller-wiki.test.ts` "reaches every page across runs instead of restarting at the head", "persists the resume cursor and continues past it", "wraps to the head when the cursor sits past the last page", "does not break a deep wiki's multi-run drain".
- **R-6** — `src/poller-wiki.test.ts` "advances the cursor when the budget is smaller than the first page's candidate list", "records the failure once the whole candidate list has 404ed", "holds the budget for every page after the first".
- **R-7** — `src/poller-wiki.test.ts` "completes a lap across passes when pages exceed the fetch budget", "keeps the lap anchor across passes and re-anchors once the lap closes", "does not report a lap the cron already walked most of", "opens a fresh lap when an explicit cursor overrides the stored one".
- **R-8** — `src/poller-wiki.test.ts` "reaps a page that survives in the index but not in the store", "still reaps a store-only orphan", "tears down the D1 rows even when the Vectorize delete throws", "keeps the store record when the FTS5 delete fails, and retries it next run", "keeps a page for retry when the store answers its DELETE with 500", "reaps nothing when the page index could not be read". `src/pipeline/embed-doc.test.ts` "reports a wiki page as failed and leaves its store record alone".
- **R-9** — `src/poller-wiki.test.ts` "caps reaps per run and defers the rest", "withholds the reap for a page the short enumeration dropped", "reaps the genuinely deleted page in the same run it withholds a live one", "withholds the reap when the existence probe cannot conclude", "keeps the probe off the walk's fetch budget and bounds its cost", "reaps a deleted page sitting behind a run of withheld candidates", "caps the probes per run and defers the candidates it never reached". "warns only, and still reaps, when the candidates are %s of the indexed pages".
- **R-10** — `src/poller-wiki.test.ts` "leaves no repo of the production six-repo run recording a failure", "defers repos it cannot fund instead of walking them into exhaustion", "brings a deferred repo to the head of the order on a later tick", "stops before the limit on the steady-state run that threw in production", "stops the whole run when the invocation reports subrequest exhaustion", "holds the cursor on the page the wall interrupted", "keeps an ordinary network error on the per-page axis", "classifies the exhaustion message and nothing else".
- **R-11** — `src/poller-wiki.test.ts` "records an unobserved probe miss as inconclusive, not as a failure", "still reports an observed all-404 miss as a failure".
- **R-12** — `src/wiki-admin.workers.test.ts`, every test. In operation, observable through the response's `done` and cursor.

## Implementation

- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — Wiki detection, listing, fetch, laps and removal
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-wiki`
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — Wiki page indexing
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — removal of Wiki mention edges
