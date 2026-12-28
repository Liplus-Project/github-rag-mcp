# github-rag-mcp Requirements Specification

Language: English | [Japanese](0-requirements.ja.md)

## Overview

`github-rag-mcp` is an MCP server that gives AI agents retrieval over GitHub project state.

The system indexes:

- issues
- pull requests
- releases
- repository documentation
- commit diffs (judgment history, including changes to deleted files)

The design goal is not transcript memory. The goal is recoverable project state.

This project treats GitHub as a shared working memory:

- Issues preserve requirements, open decisions, and task state.
- Pull requests preserve implementation, review, and CI state.
- Docs preserve stabilized understanding.
- Releases preserve shipped checkpoints.
- Commit diffs preserve the judgment history of what changed and why (including deleted files and non-`.md` extensions).

Search is used to recover the relevant slice of that state when an agent needs to act.

Counterpart:

- [github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp) provides push-based awareness.
- `github-rag-mcp` provides retrieval over durable state.

## Principles

### State over complete memory

The project does not aim to store every conversation or every reasoning trace.

Instead it preserves the state required for the next correct action.

### No unnecessary additions

The memory layer should not add speculative or decorative information that changes the meaning of the original GitHub artifacts.

### No loss of required information

The memory layer should not remove the constraints, decisions, and current status that another agent or session needs to continue the work safely.

### Human-visible memory

The source artifacts remain human-readable and reviewable. Retrieval is an index over those artifacts, not a hidden replacement for them.

## Architecture

```text
GitHub webhooks + GitHub API
            |
            v
     Cloudflare Worker
     + MCP surface
     + webhook receiver
     + cron poller
     + embedding pipeline
     + hybrid retrieval (dense + sparse + RRF fusion + cross-encoder rerank)
            |
            +--> Vectorize             (dense: BGE-M3 1024d, cosine)
            +--> D1 FTS5               (sparse: BM25, porter + trigram)
            +--> Durable Object/SQLite (structured state, watermarks)
            +--> Workers AI BGE-M3     (embedding generation)
            +--> Workers AI bge-reranker-base (cross-encoder rerank)
```

## Components

### 1. MCP Surface

The worker exposes MCP tools over HTTP.

Responsibilities:

- accept authenticated MCP requests
- expose semantic and structured retrieval tools
- return state in a format that downstream agents can consume directly

Worker Zod contracts are the source of truth. The bridge answers `tools/list` from generated static JSON without startup auth/network. `scripts/generate-tool-contracts.mjs` regenerates those artifacts; `scripts/check-schema-drift.mjs` compares all four tools against their actual served nested input/output schemas, bounds, defaults and annotations in CI. This extends the previous name/enum-only guard (#259).

#### Protocol revision: 2026-07-28, single lane

The Worker serves MCP protocol revision **2026-07-28 only**. There is no
compatibility lane for the 2025 era: a request without the revision's
per-request `_meta` envelope — including a 2025 `initialize` handshake — is
answered with the unsupported-protocol-version error naming the one revision
the endpoint serves. The SDK offers a stateless fallback for the older era;
it is deliberately not enabled (gh#224).

The reason is not that a fallback would be technically wrong, but that an
unmaintained one becomes dead code. Its removal condition is observable (no
traffic reaches the old lane) yet nobody goes and observes it. The breakage is
absorbed on a different channel instead: a minor release plus a README notice.

Consequences of statelessness:

- No session. Each request is served by a server instance built for it alone,
  so nothing is resolved from a session ID and `mcp-session-id` is not issued.
- User identity comes from the OAuth props of the request being served, read
  through the handler's per-request auth context rather than from an instance
  field.
- The Durable Objects that once served MCP (`RagMcpAgent`, `RagMcpAgentV2`) are
  out of the serving path. Their binding (`MCP_OBJECT`) and classes were removed
  and the classes deleted by the `v3` `deleted_classes` migration (#230), which
  also deletes their stored instances. `IssueStore`, which holds real data, is
  the only Durable Object class the Worker exports, and gains independent memory
  tables in #259.

The revision is a private contract between this repository's two artifacts. The
npx bridge (`mcp-server/`) is the only way to reach the Worker — `server.json`
declares stdio transport alone — so no third-party client negotiates with it,
and the bridge pins the revision instead of probing for it. The bridge's own
face toward Claude Desktop stays on SDK v1 / the 2025 era; that side is a
separate migration (gh#228).

Because the Worker is one shared deployment and each bridge is per user, the
flip is asymmetric: the Worker moves at once, while a bridge follows only when
its host process restarts. A user pinned to an older bridge version does not
recover by restarting. That cohort is explicitly cut off.

### 2. Webhook Receiver

The webhook receiver ingests GitHub events in near real time.

Supported event families:

- `issues`
- `pull_request`
- `release`
- `push`

Responsibilities:

- verify webhook signatures with `GITHUB_WEBHOOK_SECRET`
- validate GitHub source IPs
- route events to the embedding pipeline
- update both semantic and structured stores

`push` is used to detect changes in all `.md` files across the repository. The same `push` events also drive per-commit diff indexing: each commit produces N vectors (one per file with a textual patch), with embedding input being `commit message + file path + patch`. This surface makes deleted files and non-`.md` extensions searchable as judgment history.

**Doc deletions on the `push` path** tear down the same three surfaces the cron reap does — Vectorize, D1 FTS5, and the structured store — each independently, so one failing surface cannot strand the others (issue #206). The store record goes last and only when the other two came down: it is what keeps the doc on the cron reap's candidate list, so a partial teardown is finished by the next cron run instead of stranding the surviving row (issue #282). Graph edges are again not torn down, for the same reason as the cron reap: a doc vector ID is never a `doc_edges` endpoint (every endpoint is a wiki or an issue / PR vector ID). Unlike the cron reap there is no per-run deletion cap: a push payload names its own removals, so the loop is bounded by the event rather than by an accumulated backlog. The `deleted` count in the response body counts docs whose three surfaces all came down, so `removed - deleted` is the partial-teardown count visible in the delivery log; the cron reap's counter instead counts attempts, because there it doubles as the budget counter that gates the ETag hold.

### 3. Cron Poller

The cron poller is the fallback path.

Responsibilities:

- repair missed webhook deliveries
- backfill new repositories
- refresh changed issues, pull requests, releases, docs, GitHub Wiki pages, issue/PR comments, and commit diffs
- keep the stores converged even after transient failures

The poller runs hourly in the current deployment, split across four cron triggers so each invocation gets its own Cloudflare Workers subrequest budget. The heavy surfaces run one-per-cron, staggered by 15 minutes:

- **`0 * * * *` (light)** — issues, pull requests, releases, docs
- **`15 * * * *` (comments)** — issue / PR comments only
- **`30 * * * *` (diffs)** — commit diffs only
- **`45 * * * *` (wiki)** — GitHub Wiki pages only

Dispatch is performed inside `handleScheduled` by inspecting `controller.cron`. Unknown cron expressions fall through to a no-op log to prevent silent regressions when triggers are added later.

**Run budget.** One invocation holds one budget (`RunBudget`, `src/run-budget.ts`), shared by every repository and surface it walks. The limits are constants in that file and nowhere else (`INVOCATION_LIMITS`), set for Workers Free; another plan changes them there (issue #311).

| Class | Free limit | What counts |
|---|---|---|
| external | 50 | every outbound `fetch` (GitHub API, `github.com`, `raw.githubusercontent.com`, the App token request), each redirect hop, and every Workers AI call |
| internal | 1,000 | every Durable Object request, Vectorize call and D1 query |
| d1 | 50 | every D1 query; a `batch()` is one. Counted in internal as well |

The external and internal limits are Cloudflare's documented ones ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)), as is the D1 figure ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)). The documentation does not say which class Workers AI, Vectorize and Durable Objects fall in. Production does: in the eight runs observed to hit the limit (2026-08-15T03:45Z and seven on 2026-11-30), the rejected request was exactly the 51st of outbound requests plus Workers AI calls, while Durable Object, Vectorize and D1 calls kept succeeding after it. The D1 figure was not seen enforced — one run made 62 queries without a rejection — and is obeyed anyway, because a rejected FTS5 write is logged and not retried on the issue, release, comment and diff surfaces.

- **Stop before the limit.** A unit of work (an issue, a release, a doc, a comment, a commit, a wiki page, a deletion) starts only if its worst-case cost fits what is left, minus a small reserve (`INVOCATION_RESERVE`). What it spends is counted at the call itself: `budget.fetch` for requests, wrapped bindings for the rest. If the platform rejects a request all the same, the budget admits nothing more in that run.
- **Deferral loses nothing.** Work the budget defers leaves its state behind it: the issue watermark is pinned before the first deferred item, releases and docs hold their ETag, the diff watermarks stay before the first commit not fully indexed, and the wiki cursor stays before the first page not read. A repository the budget cannot admit is not called at all.
- **The order rotates.** Every cron walks `POLL_REPOS` starting one repository later each hour (`rotateReposForRun`), so with N repositories each leads once every N hours and none is always behind the others. The offset comes from the cron's `scheduledTime`; nothing is stored.
- **The comment surface stores no progress.** Each run reads a repository's most recently updated parents again from the first one, so what a budget cut off there is read on that repository's next turn, and parents the per-repo fetch cap does not reach are left to the webhook path.

The per-repo caps below are separate from this budget: they keep one repository from taking a whole run.

**The ETag hold.** Three surfaces make conditional requests — issue / PR (`If-None-Match` on the issues list), releases (on the releases list), and docs (on the repository tree) — and one rule governs all three: **a run that left work behind does not store the ETag it just received.** Work is left behind whenever an item did not reach the retrieval surfaces, whatever the reason — a per-run cap deferred it, or its embed failed. Either way the item carries a retry marker (an empty `bodyHash`, or a `blobSha` the store never advanced) and needs the next run to look at it again; a stored ETag makes that run's conditional request answer 304 and return before it does, leaving the marked item to wait for some unrelated item on the same surface to change. `lastPolledAt` still advances, so a holding run stays observable.

The rule is deliberately one condition rather than three, because per-surface conditions drift apart: the releases branch watched its upsert cap alone and the docs branch watched its two caps, so on both an embed failure still refreshed the ETag and stalled the retry (issue #211). The issue / PR surface reached the general form first (issue #215). *Holding* is expressed as "keep the previously stored ETag" on the releases and docs surfaces and as "store none" on the issue / PR surface; the two are equivalent, because a run that received a 200 for the stored ETag has proved the surface already differs from it, so the next request is answered 200 either way.

The remaining ingestion surfaces are outside this rule by construction, not by omission: the comment poller issues no conditional request (it walks its parents from a cursor held in its watermark's `etag` column), and the wiki poller's `etag` watermark column holds its walk cursor rather than an HTTP ETag.

The issue / PR poller fetches `(lastPolledAt, now]` sorted by `updated_at` ascending, at most `MAX_PAGES_PER_RUN` × 100 = 200 items, and embeds at most `MAX_EMBEDDINGS_PER_RUN` = 50 of them. It obeys the same watermark invariant as the commit-diff surface: **the watermark never advances past the earliest item the run left off the retrieval surfaces** — deferred by the embedding or run budget, or failed to embed. The two bounds are separate: how far the fetch reached (the poll start time, or the last fetched item when pagination capped) is an upper bound, and the ingest boundary pins the watermark below it, one second earlier so GitHub's `since` filter still re-includes the boundary item.

Without that pin the surface leaked at a rate of fetched-minus-embedded per run. Both of the old watermark branches landed *above* every deferred item — the batch is ascending, so the budget always runs out on its newest end — and the deferred item's empty `bodyHash` marked it for a retry that no later `since` window would ever fetch. Measured 2026-08-03, that left about 55% of the issue and pull request history of the indexed repositories absent from the index, scattered rather than in contiguous ranges because the loss follows `updated_at` order and not number order (issue #210). **The ETag is withheld on the same condition**, per the ETag hold above.

The releases poller reads the whole releases list in one conditional request and upserts at most `MAX_RELEASE_UPSERTS_PER_REPO_PER_RUN` = 10 of them per repo per run. It needs no watermark of its own — the list is bounded and re-read in full — so the ETag hold is its only leftover mechanism: releases the cap deferred, and releases whose embed failed, are both stored with an empty `bodyHash` and are reachable next run only because the ETag was held (issue #149 / #211). Releases the run budget deferred are left unwritten, and hold it too.

The commit-diff poller runs in two phases:

- **forward phase** — enumerates the window `(lastPolledAt, pollStartTime]` and ingests its **oldest** commits first, acting as redundancy when webhook delivery has stalled. Watermark namespace: `diffs:${repo}`.
- **backward phase** — walks backward through history using `until=oldestUnprocessedDate`, backfilling commits that predate the webhook or a fresh deployment. Watermark namespace: `diffs_backfill:${repo}`.

Each phase is bounded on two axes per repo per run: at most 5 commits, and at most `diffFileBudgetPerPhase` files. Upserts through `processAndUpsertCommitDiff` are idempotent on `(repo, commit_sha, file_path)`, so overlap between webhook and either phase is safe.

A commit count does not bound what a phase spends. Each indexed file costs 3 subrequests worst case — the D1 FTS mirror write, the store row, and the amortised share of its embed batch (a batch spends 2 and holds at least 2 files, since `MAX_EMBEDDING_INPUT_CHARS` caps an input at 8000 characters, which is at most 24000 UTF-8 bytes, and the endpoint charges a batch its input count times its longest input: 2 × 24003 = 48006 against a ceiling of 60000) — and one commit carries up to 300 files, so 5 commits span two orders of magnitude of cost. The measured consequence: a 44-file commit in the last repo of `POLL_REPOS` had all three of its embed batches rejected with `Too many subrequests by single Worker invocation` while the repos ahead of it in the loop indexed normally, and the invariant below then held its watermark on that commit — the same deterministic, cron-after-cron stall the token axis produced, on the file axis (issue #238).

`diffFileBudgetPerPhase` caps the files of one phase so that one phase cannot take the whole run: it divides 90% of the internal limit by `repoCount × 2` and converts the result to files at 3 subrequests each, with a floor of 5. It is derived from the repo list because `POLL_REPOS` grows by ordinary config commits (issue #233). Within that cap, the run budget bounds each commit further: files by the D1 queries left, embed batches by the external requests left (`maxBatches`).

The file budget can split one commit across runs. Nothing is thinned: a run indexes a prefix of the files still outstanding, and the next run reads the already-indexed paths back from the structured store (`GET /diffs`) and continues from there. That read is what makes the split converge — without it a bounded run re-indexes the same leading files every cron tick and the commit never finishes. It is spent only on a commit whose file count exceeds the files or batches the run has left, so an ordinary commit costs nothing to find out, and a store error on it counts the commit as failed rather than as "nothing indexed yet", which would silently restart it.

Both phases obey one watermark invariant: **a watermark never moves past a commit that has not been successfully ingested.** A commit counts as ingested only when its detail fetch succeeded and `processAndUpsertCommitDiff` reported zero failed files *and* no files left outstanding — embedding and Vectorize failures are reported by return value rather than by throwing, so the return value is part of the check. The criterion is the dense side only: a D1 FTS mirror or store-row failure is logged by the pipeline and deliberately not counted, since the vector has already landed and the sparse index reconciles on reindex; gating the watermark on the mirror would let an FTS-side outage stall the whole diff surface. Consequences:

- a failed commit, a commit the file budget only partly indexed, and every commit either per-run cap deferred, all stay inside the next run's window. A partly-indexed commit is not an error — it is mid-split, and holding the watermark is what keeps the rest of its files reachable
- a failed commit list leaves the watermark untouched, so the whole period stays retryable
- the forward phase must know the oldest end of its window before advancing, so the window is enumerated with a 100-entry page; a full page means "not enumerable" and the window end is halved (at most 8 times) until one page covers it. If even then the window overflows, the run holds the watermark and logs — a visible stall is preferred over a silent gap.

The tradeoff is liveness: a commit that fails on every attempt blocks its phase's watermark. The run log names the boundary commit, and `POST /admin/diff-watermark` (see the installation guide) moves the watermark manually — the same endpoint used to replay a period whose commits were lost by an earlier version of the poller.

The docs poller reads the repository tree with a conditional `If-None-Match` request and diffs it against the stored doc records: entries whose blob SHA moved are re-embedded, entries present in the store but absent from the tree are reaped. **The reap tears down three surfaces** — Vectorize, D1 FTS5, and the structured store — each independently, so a Vectorize failure cannot strand the D1 rows users actually retrieve. The store record goes last and only when the other surfaces came down: the reap reads its candidates from the store, so dropping the record while a row survived elsewhere stranded that row for good and the deleted doc kept answering searches (issue #282). The wiki reap follows the same rule. On the write side, a failed FTS5 upsert fails the whole doc or wiki upsert, so the store keeps the old version and the next poll retries the page. It is three and not the wiki reap's four because a doc vector ID is never a `doc_edges` endpoint: the two writers are `indexWikiEdges`, whose source and computed destination IDs are wiki vector IDs, and `indexIssueEdges` (issue #305), whose source and computed destination IDs are issue / PR vector IDs. Add the edge teardown here if that invariant changes (issue #203). The reap reaches only the current vector-ID generation; the pre-migration generation is unreachable by construction and is cleaned out separately (see Vector Store, "Pre-migration generation").

**Reap budget.** The reap is capped at `MAX_DOC_DELETIONS_PER_REPO_PER_RUN` (default 5) per repo per run, the same guard the wiki reap carries: a single PR removing 66 `.md` files puts all of them on one run. The drain is monotonic, since a reaped doc's store row is gone and the leftover set only shrinks. This surface therefore has four ways to leave work behind, and **any one of them holds the tree ETag back** per the ETag hold above: the fetch cap or the run budget leaves changed docs unprocessed (issue #149 / #311), the delete cap or the run budget leaves deletions unreaped (issue #203 / #311), a failed embed leaves a doc whose store row still carries the old `blobSha` (issue #211), and a partial teardown leaves a deleted doc whose store record was kept (issue #282).

Neither the docs nor the releases loop carries an embedding cap of its own. Their fan-out caps (10 each) sit below `MAX_EMBEDDINGS_PER_RUN` = 50 and bound the embed count by construction, so the guards those loops used to hold were unreachable — and unreachable code left the reader unable to tell whether it also owed the ETag hold, which is how the issue #211 hole read as ambiguous rather than as a defect. **That constant relation is asserted by a test**, not left to the comments at the cap sites: fan-out caps on this repo get retuned (issue #134 took the comment fetch cap from 30 to 10), and raising one past 50 would otherwise remove the surface's embed bound in silence. A failing assertion is not a verdict that the new cap is wrong — it says the loop now needs its embedding guard back, folded into that loop's ETag-hold condition so a deferred item still holds the ETag.

The wiki poller runs in the `:45` cron and is the only ingestion path for GitHub Wiki content. Wiki pages live in a separate git repo (`{repo}.wiki.git`) that GitHub does not expose through the REST API or webhook events; the poller therefore performs three lightweight HTTP calls per repo:

1. Probe `https://github.com/{repo}.wiki.git/info/refs?service=git-upload-pack` to detect whether the wiki exists (200 = present, 404 = disabled or absent — skip the rest).
2. Scrape the public `/{repo}/wiki/_pages` HTML index for page slugs (the link href shape `/{repo}/wiki/{slug}` is stable enough for a tolerant regex; underscore-prefixed pseudo-pages like `_pages` / `_history` / `_new` are filtered out). Two details of the index are load-bearing (issue #184): `Home` is never listed even though it exists, so it is unioned into the enumeration unconditionally; and the slug is a *lossy* rendering of the page title (`E. Li+language` routes to `E.-Li-language` while the file is `E.-Li+language.md`), so the link text is kept as a second filename candidate.
3. For each page, fetch the raw markup body from `https://raw.githubusercontent.com/wiki/{repo}/{name}.{ext}`, where `name` is the title-derived filename first and the slug second. Markup extension is detected via probe order (`md` → `markdown`); subsequent polls reuse the previously found extension to skip the probe. The narrowed probe set is deliberate — every miss spends one of the run's external requests (issue #130).

Change detection uses a content SHA-256 hash (no git blob SHA is available without invoking the wiki git smart-HTTP protocol). Pages whose hash differs from the stored value are re-embedded.

**Coverage.** The page walk is bounded by `MAX_WIKI_FETCHES_PER_REPO_PER_RUN` (default 20), counted per *HTTP attempt* rather than per page so a page needing several candidates cannot exceed the ceiling by fanning out. Because the budget is smaller than a deep wiki, the walk is **circular and resumes from a stored cursor** — the last slug probed, held in the `wiki:{repo}` watermark row's `etag` column, so no schema change was needed. Every page is therefore reached within ceil(pages / budget) runs. Restarting at the head of the enumeration each run is what made pages past position ~20 structurally unreachable and left most of a 77-page wiki unindexed (issue #184). `MAX_WIKI_EMBEDDINGS_PER_RUN` (default 30) remains a separate axis: it caps the Workers AI embed budget, not the walk.

**Run-wide budget.** Every budget named above is *per repo*; the sum over `POLL_REPOS` is bounded by the run budget (above). A pass is admitted only if it can fund its existence probe, the `_pages` scrape and its first page. The walk then stops before the first page that no longer fits, with the cursor before it, and the reap is skipped or cut short the same way (a withheld reap costs nothing, because the candidate set only shrinks). Repositories that cannot be admitted are not called: their cursors stay where the previous run left them.

**If the limit is hit anyway.** The binding throws and names itself, and exhaustion is terminal for the invocation, so the first sighting ends the run: the page being probed is left unobserved with the cursor unmoved, the reap is skipped wholesale, and every remaining repo is deferred untouched. An exhausted existence probe is not read as "no wiki" (issue #248, issue #311).

**Observed and unobserved misses are separate counters.** A page whose every candidate answered 404 is an observation and counts as `failed`. A page whose probes *threw* is not — subrequest exhaustion throws — and counts as `inconclusive` instead. Both were reported identically under the literal "all candidates 404", which is how eight pages that were present read as missing. `inconclusive` still advances the cursor: the page is retried on the next lap, whereas holding it would let one permanently unreachable page stall the walk.

**The budget yields to the first page.** A probe the budget cuts short is not an observed 404, so the walk breaks *before* the cursor moves and retries the page next pass (issue #185). That self-heals only when the next pass can afford the page's whole candidate list; a budget below it re-probes the same page forever and the walk never advances (issue #192). So while the pass has visited nothing, the candidate list outranks the budget: the first page always runs its probes to the end, and a miss there is a real all-candidate 404 that counts as a failure and moves the cursor. Every page after the first keeps the strict check. The overrun is bounded by one page's candidate count minus one — at most 3 subrequests, once per pass — and it is the only case where a pass's `fetches` may exceed its budget. A pass is admitted only if the run budget has room for that whole list.

**Lap completion.** A second watermark row, `wiki-lap:{repo}`, holds the *lap anchor* — the slug the current sweep started after. The pass reports `wrapped: true` when it reaches the page immediately before the anchor, i.e. when the cursor has come all the way back around, and the anchor then moves to that page so the next lap starts after it. This is what makes the admin endpoint's `done` reachable: reporting "this one pass saw every page" can never be true for a wiki with more pages than one pass may fetch, so the documented "call until `done`" loop had no terminating condition (issue #188). The anchor is resolved by slug order rather than by a stored index, so a page added or deleted mid-lap cannot desync it. An explicit `cursor=` override opens a fresh lap at that point.

**Orphan reap.** Pages absent from the current `_pages` index are removed from Vectorize, D1 FTS5, the graph edge table, and the structured state store. The candidate set is the union of the structured store *and* the live `search_docs` rows: a page missing from the store but still present in the index is invisible to a store-only diff, which is how eight renamed-away pages stayed resolvable in search for months (issue #184). Four guards bound the blast radius — reaping is skipped entirely when the `_pages` index could not be read (an empty slug set means "we are blind", not "everything was deleted"), every remaining candidate is probed for existence before it is deleted (below), the pass is capped per repo per run on two separate budgets — `MAX_WIKI_DELETIONS_PER_REPO_PER_RUN` (default 5) for deletes and `MAX_WIKI_REAP_PROBES_PER_REPO_PER_RUN` (default 15) for probes — and each surface is torn down independently so a Vectorize failure cannot strand the D1 rows users actually retrieve.

**Pre-reap existence probe.** The index-unreadable guard covers a *total* enumeration failure. A **partial** one — `_pages` returning fewer pages than the wiki holds — is indistinguishable from a real deletion at the set level, and pushes live pages into the reap set; the per-run cap slows that but does not stop it, because the cron repeats. So the check leaves the set and addresses the page: each candidate's raw content is fetched, and only an observed 404 on every candidate extension authorizes the delete (issue #187). A 200, a network error, or any other status withholds it and is reported as `orphansWithheld`; withholding cannot deadlock, since a page that really was deleted keeps answering 404 and drains on a later run. The verdict is per page, so a legitimate bulk deletion still drains at the normal rate. The probe addresses `raw.githubusercontent`, not the rendered `github.com/{repo}/wiki/{slug}` URL: measured 2026-08-01, a nonexistent page there 302-redirects to the wiki root and lands on 200, so it can never report absence. Cost is at most one subrequest per candidate per extension (`md`, `markdown`), spent outside the walk's fetch budget but inside the run budget, and bounded by the probe budget at 30 per repo per run. **Withholding spends a probe, not a delete slot.** Charging it to the delete budget was correct for the index but wrong for the drain: the candidate list is stably sorted, so while an enumeration stays short the same withheld heads fill the delete budget on every run and a page that really was deleted, ordering behind them, is never reached until the enumeration recovers (issue #197). So the loop walks the whole candidate list and stops on whichever budget runs out first, and `orphansDeferred` reports what it never reached rather than what fell past the delete cap. Residual gap, unchanged from before the guard: a page stored under a title-derived filename (`E.-Li-language` → `E.-Li+language.md`) answers 404 to its own slug, and the link text that carries the filename only exists in the enumeration the page is missing from. A separate warn-only log fires when the candidate set reaches half the indexed page set — a ratio cannot separate a bulk cleanup from a short enumeration, so it decides nothing and only leaves the shape of the run readable.

**Immediate recovery.** `POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG]` runs the same pass on demand with an explicit fetch budget (1..40, default 20), sharing the cron's cursor so the two advance one another. Call it repeatedly until the response reports `done: true` — one lap takes ceil(pages / limit) calls, not one; pass an empty `cursor=` to restart the walk (and the lap) from the head. Each call is its own Worker invocation and therefore gets its own run budget, which may stop it before `limit`.

### 4. Embedding Pipeline

Embedding model:

- `@cf/baai/bge-m3`

Current implementation:

- 1024 dimensions
- cosine similarity
- body hash comparison for issue and release change detection
- blob SHA comparison for documentation change detection
- commit diffs are append-only: once `(commit_sha, file_path)` is indexed it is not recomputed

Responsibilities:

- prepare embedding input from title + body or path + content
- skip unchanged records when safe
- upsert vectors with metadata into Vectorize
- mirror the same content into the D1 FTS5 `search_docs` table for the sparse (BM25) side, choosing tokenizer_kind `nat` or `code` by surface type
- keep retryable failures detectable on the next run
- D1 FTS5 upsert failures do not invalidate a successful Vectorize upsert on the embed path; the stored bodyHash drives the next attempt and the next reindex reconciles the sparse side
- on the metadata-only path (state / labels / milestone / assignees changed, body did not) a failed mirror write is **not** best-effort: the diff baseline is held so the next poll or webhook delivery retries. The baseline is the IssueStore record itself, so advancing it past a failed mirror makes the miss permanent — a state-only change never brings the body change the embed path waits for (issue #209)
- the dense and sparse mirrors on that path are written independently: a row with no vector (issue #210) still gets its sparse state updated
- for commit diffs: batch-embed a commit's file list through Workers AI (`text: string[]`) and upsert each batch's N vectors in one `VECTORIZE.upsert` call
- batches are cut on what the endpoint charges a call — its input count times its longest input — not on the sum of the inputs, not on a file count, not on an estimated token count, and not on a character count. The ceiling is the endpoint's per-call context, not bge-m3's documented 8192-token per-input maximum, and it is unpublished, so `WORKERS_AI_BATCH_CONTEXT_LIMIT` records it from the rejections (`3030: Max context reached 60678 tokens but model supports only 60000`). What those rejections count is `count × longest`, not a sum: four of them divide exactly by their input counts — 18 × 3371 = 60678, 17 × 3789 = 64413, 20 × 4296 = 85920, 16 × 4296 = 68736 — and the last two are the same commit sent at different counts with the per-input quotient unchanged, which a true sum could only produce if the 4 dropped inputs had been identical in length. The endpoint pads every slot of a batch to its longest member and bills the padded width across the whole count. Bytes remain the unit each input is measured in, because they *dominate* the token count rather than approximating it: byte fallback is the finest split the tokenizer can make — a character the vocabulary lacks is decomposed into the bytes of its UTF-8 encoding — so no token spans less than one byte of the input, and one input's cost is its byte length plus `TOKEN_OVERHEAD_PER_INPUT`. That overhead is 3: the two sentinels the model wraps around each input (`<s>` … `</s>`), plus the SentencePiece word-boundary marker, which is emitted as a token of its own where it does not merge into the first piece and so consumes no byte. It is charged per input rather than as one flat reserve because nothing bounds a batch's input count, and many tiny inputs — each carrying its own three — is where a flat reserve comes up short. The three budgets before this one all bounded the *sum* of the inputs, in three successive units, and the endpoint kept rejecting the same batches at the same figure. The first estimated tokens, reading ASCII at 3 characters per token while bge-m3 splits a diff patch nearer 1.4 — `+`/`-` prefixes, indentation, punctuation and short identifiers all tokenize small — so it ran about 2.1x optimistic and passed 60678- and 64413-token batches as fitting a 30000-token budget (issue #241). The second charged characters, on the premise that a token spans at least one character; byte fallback is exactly the case that breaks it, since one 3-byte Japanese character can cost 3 tokens, and production answered a batch charged at most 60000 characters with 68736 tokens — 1.146 tokens per character (issue #244). The third charged UTF-8 bytes, which are below every split the tokenizer can make and so were not optimistic at all — and the reported figure did not move by a single token, because the sum never appears in what the endpoint bills, whatever unit it is summed in (issue #246). What is left assumed on the per-input axis is that the tokenizer's NFKC normalization does not expand the input in bytes, which holds except for compatibility characters that decompose into several (Arabic ligatures, CJK square abbreviations) — a different class of exposure from the retired premises, which broke on ordinary diff text, where this one needs an input made predominantly of one rare block. A commit that goes over fails its whole chunk, and a commit whose vectors never landed is one the diff watermark holds on (issue #178), so the surface stalls there permanently instead of passing it by — deterministically, on the same commit every cron tick, which is what separates it from the transient subrequest overruns sharing the log (issue #236). Two properties follow from the padding that no sum axis has: the largest input sets the unit price for the whole batch, so a single large input among small ones is charged as if all of them were large, and grouping inputs of similar size is therefore what makes a batch efficient. Inputs are nonetheless taken in the order given, without sorting — the caller slices its parallel arrays (files, metadata) on the returned boundaries, and the position-for-position correspondence between inputs and returned vectors is what the upsert depends on, so sorting would buy fewer calls at the cost of an index-set return type and a permutation the caller has to carry, and it buys nothing against the worst case the file budget above is sized on. No margin is held under the ceiling: a bound that holds by construction has nothing left for a margin to buy, and every extra batch spends two subrequests on an invocation budget this worker already overruns. Equality with the ceiling is admissible, since the rejections name charges strictly above it. An input whose own cost exceeds the budget is sent alone — cutting it down further is the truncation axis (`MAX_EMBEDDING_INPUT_CHARS`), and dropping it would lose the file from the index. That same truncation caps one input at 8000 characters, which is at most 24000 bytes, so `2 × 24003 = 48006` fits and a batch holds at least 2 files whatever the payload is made of, which is the floor the poller's per-file subrequest estimate rests on. That floor is unchanged by the move off the sum: the two formulas agree exactly on a batch of equal inputs, which is the case it is read off, and the file budget above still covers it at exactly 3 subrequests per file

**Missing-entry repair.** The watermark fix stops the leak but does not fill the hole: a stranded item is only re-fetched when its `updated_at` moves, and closed history never moves again. `POST /admin/backfill-issue-index?repo=owner/repo` (see the installation guide) walks the gap directly — the repository's issue-number space is dense and bounded, so the numbers with no `search_docs` issue / PR row are exactly the missing set, and a numeric cursor states how far the sweep has reached. A timestamp cursor over the same set would reintroduce the ordering the defect exploited. Numbers GitHub no longer has (deleted or transferred) answer 404 and are counted rather than retried. The ingest is forced past the body-hash check: every candidate is known to be missing a retrieval surface, and a matching hash — which an embed whose FTS5 mirror failed leaves behind — would otherwise skip it permanently. Unlike the state repair this one embeds, so every candidate carries the full ingest fan-out and the caller drives the sweep one batch at a time; `dry_run=true` measures the gap without spending it. The sweep obeys the same invariant as the poller's watermark: **the cursor never advances past the first candidate a call failed to ingest**, so a per-call limit set too high costs a wasted call rather than a missed item, and the result does not depend on how accurately that limit models the subrequest budget (issue #216). A number GitHub no longer has is exempt — nothing will ever ingest it, so holding there would stall the sweep instead of bounding a retry. The tradeoff is the poller's: a candidate that fails on every attempt stops the sweep. Here that is visible rather than silent (`nextCursor` comes back equal to the `cursor` passed in), and because a human or an AI drives this endpoint rather than cron, stepping over the blocking number is a matter of passing the next `cursor` by hand.

**Stale-state repair.** Rows left behind by the ordering defect above keep answering searches as live items, and no ordinary poll reaches them: their diff baseline already matches GitHub. `POST /admin/backfill-issue-state?repo=owner/repo` (see the installation guide) reconciles them per repository — one paginated `state=open` listing supplies the truth, indexed `open` rows absent from it are set to `closed` on both sides, and nothing is re-embedded (the dense side re-upserts the existing values with only `state` replaced). The repair is one-way (`open` → `closed`), which is the direction the defect produced; it aborts rather than act on a truncated open listing, since absence from that listing is what marks a row closed.

### 5. Vector Store (Dense)

Vectorize is the dense side of hybrid retrieval. It stores semantic embeddings and metadata for:

- repository
- item type (`issue` / `pull_request` / `release` / `doc` / `wiki_doc` / `diff` / `issue_comment` / `pr_review` / `pr_review_comment`)
- state
- labels (individual slots label_0..3 + CSV fallback)
- milestone
- assignees (individual slots assignee_0..1 + CSV fallback)
- update timestamp
- release tag name
- documentation path (doc rows)
- wiki page slug + extension (wiki_doc rows)
- commit SHA, file path, file status, commit date, commit author, blob SHA (diff only)

Fresh-install metadata index allocation (10/10 platform slots):

- Pre-filter capable: repo, type, state, milestone, doc_path
- Stored for future pre-filter: label_0, label_1, label_2, label_3, assignee_0

`assignee_1` remains stored in vector metadata and remains available to the current post-filter, but has no metadata index. The ten-index platform ceiling makes the index allocation a priority choice: `doc_path` replaced the unused future `assignee_1` pre-filter slot so directory-scoped document retrieval can narrow the dense candidate population before ranking.

Vectorize metadata filters support AND between fields only, not OR. A query like `label_0 = "bug" OR label_1 = "bug"` cannot be expressed. Labels and assignees therefore remain post-filtered via overfetch strategy. When Vectorize adds OR or `$in`-across-fields support, the expanded fields are immediately usable for pre-filtering.

**Vector ID scheme.** IDs are `{prefix}:{base64url(sha256(parts joined by NUL))}` — a short per-surface prefix plus a 43-char digest, 45–46 bytes against Vectorize's 64-byte ID cap. The hash exists because the earlier plain-text scheme (`{repo}#doc-{path}`) overflowed that cap on long paths; it was replaced in April 2026 (`215e2e2` / PR #84).

**Pre-migration generation.** Vectors written under the plain-text scheme are unreachable from every delete path, since all of them compute the current ID. They stay in the index, answer dense queries with pre-migration content, and take a candidate slot away from the live row for the same file — deleting the file reaps only the current-generation row (issue #204). `POST /admin/purge-legacy-vectors?repo=owner/repo` (see the installation guide) closes this out per repository: the legacy ID is deterministic from the path, so the orphan set is rebuilt from the repository tree — plus an explicit `paths` list for files already deleted, which nothing left in the worker can enumerate — and deleted in capped batches, with no re-embedding. Only rebuilt legacy IDs are ever passed to the delete call, and IDs over the 64-byte cap are dropped rather than sent, since the cap rejected them at upsert time. The residue is closed rather than growing (the legacy scheme stopped writing at the migration), so the purge is one-off per repository, not a recurring job.

The vector store is the semantic retrieval layer, not the canonical state store.

### 6. Full-Text Index (Sparse, D1 FTS5 / BM25)

D1's FTS5 virtual tables provide the sparse side of hybrid retrieval.

Rationale:

- Dense-only retrieval has known recall weakness on sparse-information queries (code identifiers, proper nouns, SHA prefixes, exact terms).
- As of 2026, hybrid search is the production baseline in the industry; rerankers are a further optional layer on top.
- Cloudflare D1 is pre-compiled with SQLite FTS5 including the BM25 ranking function, and the `fts5` virtual table module is usable directly from Workers.

Schema overview:

- `search_docs` — external content table (source of truth, `vector_id` primary key). It carries the tokenizable text twice: `content` is the raw text, `content_fts` is the word-segmented form.
- `search_docs_nat_fts_v3` — active FTS5 virtual table with porter + unicode61 tokenizer for natural-language surfaces (issue / PR / release / doc / wiki_doc / comment / review surfaces). Its external content is `content_fts`.
- `search_docs_code_fts_v2` — active FTS5 virtual table with trigram tokenizer for code / SHA / identifier surfaces (diff). Its external content is the raw `content`. Superseded generations (nat v2, and both v1 tables) are retained but never queried or updated so a previously corrupt index is not touched during recovery.

Tokenizer selection:

- `porter` — stem-based matching appropriate for natural language.
- `trigram` — substring matching appropriate for SHA prefixes, CamelCase tokens, and file paths.
- A `tokenizer_kind` column on `search_docs` decides which virtual table a row is indexed in.
- Each active FTS table declares a tokenizer-filtered view of `search_docs` as its external-content relation, so the declared content rows and indexed rows are the same set. Triggers cascade inserts / updates / deletes automatically, and every branch is guarded by `tokenizer_kind`: a row is inserted into and deleted from exactly one FTS5 table. Sending an FTS5 `delete` command to the opposite tokenizer for a row it never indexed is forbidden because it corrupts the external-content index.
- Recovery creates a fresh FTS generation and backfills each table with a `WHERE tokenizer_kind = ...` filter. It does not use FTS5 `rebuild`, because `rebuild` would copy every `search_docs` row into each tokenizer and violate the same isolation invariant.

Word segmentation (natural-language side):

- `unicode61` breaks tokens on non-alphanumeric characters only. Japanese has no such separators, so an entire run of kana/kanji is indexed as one token and a Japanese phrase query matches nothing — hybrid retrieval silently degraded to dense-only for the majority of this corpus.
- D1 cannot load a custom tokenizer: `tokenize = 'icu'` fails with `no such tokenizer: icu`. The word boundaries therefore have to be inserted before the text reaches SQLite.
- `Intl.Segmenter` (available in workerd, no dependency) does that split. It runs on both sides of the index: the ingest path stores the segmented text in `content_fts`, and the query path builds the nat `MATCH` string from the segmented query. Symmetry is the correctness condition — the segmenter over-splits some katakana words, which costs precision but not recall, because the query is split the same wrong way.
- Text containing no CJK is passed through verbatim, so English behavior is byte-identical to the previous generation.
- The nat and code branches build **separate** `MATCH` strings from the same query: segmented for nat, raw for code (inserted spaces would break trigram substring matching).
- `content` stays raw because the reranker consumes it and the trigram index indexes it.
- Migration 0006 can only seed `content_fts` with a copy of `content` (the segmentation exists only in JS). `POST /admin/backfill-fts-segments` re-segments the existing rows in batches, driven by a `rowid` cursor; it is idempotent (a row already segmented is skipped without a write), so an interrupted run can simply be restarted.

Query length tiering (nat side):

- A conjunctive `MATCH` (every token required) gets monotonically harder to satisfy as the query grows. Measured on production against one indexed document: 3 tokens returned 3 candidates, ~12 returned 2, ~17 returned 0. Natural-language questions live in exactly that band, so the sparse half of hybrid retrieval was effective for short keyword strings only.
- The cliff is language-independent. Japanese reaches it sooner because segmentation turns particles into standalone tokens, but a long English question falls off it too — so the fix is language-independent as well: no stopword or particle list is maintained.
- The nat side therefore issues **two** `MATCH` strings, strict (all tokens) and relaxed (any token), as separate arms of the same UNION with a `tier` column, ordered by tier before BM25 score. Strict hits keep exactly the ranks they had; the relaxed arm can only append below them, so short-query precision does not regress, and it becomes visible only insofar as the strict arm under-fills `topK` — which is the failure mode itself. No query-length threshold is needed.
- Relaxed-tier precision is carried by BM25: IDF weighting ranks documents covering more (and rarer) query terms above the rest and drives high-frequency function words (`の` / `は` / `the` / `of`) toward zero contribution. That is the ranker doing what a stopword list would have done, without one.
- Both tiers ship in a single statement rather than "retry with OR when AND returns nothing": the retry shape costs a second D1 round-trip per query and would leave the measured mid-band (~12 tokens, 2 weak hits) unimproved. Cost accepted: the relaxed arm walks the posting lists of every query token, so a long query reads more rows than before. The next lever, if that ever bites, is IDF-aware term pruning via an `fts5vocab` table.
- Because a document can be returned by both tiers, results are deduplicated by `vector_id` (best tier, then best score wins) before the `topK` cap.
- The code (trigram) arm stays strict. Substring matching over identifiers does not have the same cliff.

The `vector_id` mirrors the Vectorize vector ID (deterministic SHA-256 based) so RRF fusion can join dense and sparse hits without an extra round-trip.

Metadata filters (`repo`, `type`, `state`, `milestone`) are applied as SQL WHERE predicates, matching the pre-filter capability of the Vectorize side.

BM25 ranking is obtained via the `bm25(<fts_table>)` auxiliary function (lower score = better); scores are converted to ranks for RRF fusion.

### 7. Structured State Store

Durable Object with SQLite stores structured records for:

- issues and pull requests
- releases
- documentation file state (repo `docs/` and other tracked `.md`)
- GitHub Wiki page state (page slug, extension, content hash)
- commit diff file state (one row per file-in-commit)
- polling watermarks

This store supports:

- time-ordered activity scan through `search` (empty or omitted query)
- enrichment of semantic search hits

**Recency window.** Every `/recent*` endpoint reads a half-open window `[since, until)` over the surface's own timestamp column (`updated_at`, `published_at`, `commit_date`), newest first, capped at `limit` rows. Rows sharing a time are ordered by primary key, and `after` resumes a read behind a given row. Both bounds are part of the SQL. Applying `until` to the returned rows instead is what made old windows unreachable: the cap takes the newest rows first and the filter then drops all of them, so a window holding thousands of rows still read as zero (issue #194). The per-endpoint cap stays — it bounds the subrequest / D1 read budget — but it now truncates the window rather than replacing it.

### 8. Graph Index (D1 `doc_edges`)

An additive graph layer that indexes three kinds of relationships: mentions between Decision-Structure wiki entries (kebab-case wiki pages), the typed relations an issue / PR body declares under `## Related Issues` (issue #305), and the other issues / PRs that body cites (issue #404). A third surface alongside dense (Vectorize) and sparse (FTS5). It is **traversed only when explicitly requested** (`graph_expand`); by default a search reads only one step of it, for `cited_results`, and never lets it affect `results`. New judgments are recorded in issue comments and `## Related Issues` rather than in the wiki since Liplus-Project/liplus-language#2257; the wiki stays as a read-only source, so its mention edges are kept.

- **Schema**: `doc_edges(src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)` (`migrations/0002_graph_edges.sql`). src/dst are deterministic vector IDs: wiki vector IDs (`wikiDocVectorId`) for mention edges, issue / PR vector IDs (`vectorId`) for related-issue edges. The two sources never share an endpoint scheme, and no schema change was needed: `edge_kind` was already a free-text column.
- **Edge extraction**: at wiki index time (`processAndUpsertWikiDoc`), when another known wiki slug in the same repo appears in the content, an A→B "mention" edge is written (`indexWikiEdges` in `src/graph.ts`). **Deterministic slug-match (no LLM, no lossy extraction)**; the dst ID is computed, so dangling edges to not-yet-indexed pages are allowed.
- **Related-issue edges (issue #305)**: when an issue / PR body is embedded (cron poller `processIssues` and the `issues` / `pull_request` webhook, both on `embedded: true`), `indexIssueEdges` replaces that item's outbound edges with what its current body declares. The section runs from a `## Related Issues` heading to the next heading; fenced code blocks are skipped. Each line of the form `- <relation>: <owner/repo>#<n> — ...` or `- <relation>: #<n> — ...` becomes one edge whose `edge_kind` is the relation label. Only the five labels `similar` / `previously-solved` / `failed-approach` / `supersedes` / `depends-on` are read; any other word is not a relation and produces no edge. `#<n>` alone means the source's own repository; a repository written in a different letter case is folded onto the source's spelling. Self-references are dropped, and because the primary key is (src, dst), a target named twice keeps the first line's relation. `src_slug` / `dst_slug` hold `owner/repo#n`, and the row's `repo` is the source's repository, also for a cross-repository target. Extraction is string matching only, no LLM. A body edit that changes or removes a line tears down the old edge through the same delete-then-insert; a metadata-only change does not touch edges. Edge writes are best-effort like the wiki mention edges: a failure is logged and does not fail the ingest.
- **Citation edges and `cited_results` (issue #404)**: `indexIssueEdges` also records each issue / PR the body refers to outside a typed line as a `cites` edge, and search mode returns up to 5 issues / PRs the 5 best-ranked issues / PRs cite in a separate, unscored `cited_results`. Requirements: [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md) R-8, R-9.
- **Traversal**: `queryNeighbors` walks 1–2 hop undirected neighbors, `cites` edges excluded, of the seeds via `WITH RECURSIVE` (standard SQLite, no extension). Seeds are the result rows' vector IDs plus, for each comment / review row, its issue / PR's `vectorId(repo, number)` (`graphSeeds`, issue #307): related-issue edges are keyed on the item, so a comment ranked first would otherwise reach none of them. Seeds are never returned as neighbors, the added item included; its `graph_from` is `owner/repo#n`.
- **Retrieval integration**: `search` gains `graph_expand` (default false) / `graph_hops` (default 1). Only when true, the final result set seeds a traversal and related wiki pages and issues / PRs are returned as a **separate axis** — a `graph_results` array alongside `results`, never merged into it (issue #234). **When false no traversal runs and `graph_results` is absent entirely.**
- **Issue / PR rows (issue #316)**: a `graph_results` row for an issue / PR carries `url` = `https://github.com/<owner/repo>/issues/<n>` (the form the keyword axis uses), `title` = the title stored in IssueStore (`owner/repo#n` when none is stored; a failed lookup does not fail the search), and `graph_from` = the seed as `owner/repo#n`. Wiki rows are unchanged.
- **Path verification (issue #316)**: an edge is reinforceable when both indexed nodes it was traversed across match it, in either direction. `mention`: both nodes are wiki pages of the edge's `repo` whose slugs are the endpoints. A relation kind: both nodes are an issue / PR whose `owner/repo#n` is the endpoint, and the src node is in the edge's `repo`; the dst may be in another repository. Any other kind, or any mismatch, excludes the whole path. The two sources share the strength key `[repo, src_slug, dst_slug, edge_kind]` without collision: their `edge_kind` values are disjoint.
- **Axis separation (issue #234)**: the graph axis has no relevance score — `doc_edges` carries no weight and traversal orders by hop only. Fusing it into the keyword ranking therefore required inventing one, which shipped as `score: 0` rows at the tail of `results`; a consumer could not tell those apart from candidates the rankers scored at zero, so graph-derived candidates could not compete for rank at all. The fix is to stop fusing rather than to invent a score: within its own array `graph_hop` ascending is sufficient ordering (1 hop is nearer than 2), so no common scale is needed. Items on this axis carry identity, `graph_hop` and `graph_from`, and **no** score field — absence of a score is not a score of zero. `count` counts the keyword axis; `graph_neighbors` counts the relationship axis. Consumer triage, stated in the tool description: on both axes = two independent paths agreed (strongest); keyword only = the words matched; relationship only = the vocabulary did not match but the entry is structurally adjacent. The general property is that a single fused ranking has nowhere to report per-axis health — the same property that made the Japanese-query sparse-side zero (#180) visible only after `fusion` was switched to a single ranker.
- **Delete fan-out**: on wiki page deletion, and on an `issues` / `pull_request` webhook `deleted` delivery (issue #305), `deleteEdgesForVector` removes edges touching that vector in both directions — the item's own edges and the edges other items point at it. The repository-docs reap does not call it, because a doc vector ID is never an endpoint here (issue #203).
- **Backfill**: `POST /admin/backfill-edges?repo=owner/repo` (GITHUB_TOKEN header) re-extracts edges from the stored content of already-indexed wiki pages (no GitHub refetch). With `kind=issue` (issue #307) it rebuilds related-issue and `cites` edges from the stored issue / PR bodies, one `rowid`-cursor batch per call (`cursor` / `limit`, returns `nextCursor` / `done`), so items indexed before issue #305 gain their edges without waiting for a body change. The stored text is `title + "\n\n" + body`, read after the first blank line; an item whose stored text hit the embedding input cap is skipped (`truncatedSkipped`), because the cut may have dropped its section and the delete-then-insert would tear down edges the live path wrote from the full body.
- **Evaluation**: real-use observation after ship (does judgment-learning surface related decisions), not an offline eval harness.

## Retrieval Model

The retrieval layer supports a 3-tier pipeline: hybrid search (dense + sparse), RRF fusion, and cross-encoder reranking, with structured filtering applied along the way (the 2026 production baseline).

### 3-tier Hybrid Retrieval (default)

Expected retrieval behavior:

1. Generate an embedding for the query via Workers AI BGE-M3.
2. Build Vectorize metadata filter (dense side) and D1 SQL WHERE clause (sparse side) from the same structured params (repo, state, type, milestone, and document `path_prefix` are pre-filtered on both sides).
3. Overfetch internally on both sides (requestedTopK × 5, max 50). Unconditional: entity aggregation (step 8) collapses several rows into one result on every path, so the candidate pool must exceed top_k even when the reranker is off. The reranker processes at most 50 candidates per call.
4. Query Vectorize (dense) and D1 FTS5 (sparse, BM25) in parallel.
5. Combine the two rankers via Reciprocal Rank Fusion (RRF, k=60).
6. Post-filter labels (AND logic, expanded fields + CSV fallback) and assignee over the fused view.
7. When the reranker is enabled (default ON), re-score the post-filtered candidates with `@cf/baai/bge-reranker-base` and reorder by reranker score, descending.
8. Collapse rows that point at the same entity, keeping the highest-ranked row as the representative (see Entity Aggregation).
9. Trim to requestedTopK and return results with structured context.

#### Reciprocal Rank Fusion (RRF)

RRF formula:

```
score(d) = sum_over_rankers ( 1 / (k + rank_r(d)) )
```

- k = 60 is the canonical value from Cormack et al. (2009) and the de-facto default in production hybrid search (Elasticsearch, Vespa, Milvus).
- `rank_r(d)` is the 1-based rank of document d under ranker r; documents missed by a ranker contribute 0 from that ranker.
- Dense and sparse scores have non-comparable scales; normalizing to rank is what makes fusion valid.
- Documents that appear in only one ranker still get partial credit, which boosts recall.

### Cross-encoder Reranker

The 3rd tier reranker uses `@cf/baai/bge-reranker-base` (Workers AI).

Rationale:

- As of 2026, the cross-encoder reranker is treated as a baseline production layer (hybrid + reranker), not an optional add-on. Cloudflare's AI Search primitive (2026-04-16) ships `@cf/baai/bge-reranker-base` as the rerank stage.
- Bi-encoders (BGE-M3) and sparse BM25 are strong on recall but weaker on precision@k than cross-encoders. Re-scoring the top RRF-fused candidates with a cross-encoder lifts precision without re-architecting the recall layer.
- Reranking uses the same `env.AI` primitive as BGE-M3 embedding, so no additional binding is required.

Implementation constraints and known limitations:

- bge-reranker-base inherits BAAI's 512-token context window. Each `(query, candidate content)` pair is truncated by character budget (query: 200 chars max, pair total: 1700 chars max) since no tokenizer is available in Workers.
- Diff candidates use the same query-dependent content budget on sparse and D1-backfilled paths. Only stored content shorter than the existing 8000-character ingestion cap is eligible: cap-reaching content may have lost its real boundary and retains the raw prefix even if one path/hunk quotation survives. When `type=diff` and `file_path` uniquely identify the stored `commitMessage + "\n\n" + filePath + "\n\n" + patch` boundary and the remaining patch starts with a complete unified-diff hunk header, the reranker receives the full path, a commit first line capped at 120 characters, then the patch prefix. Path/headline/separator overhead cannot exceed half the content budget, reserving at least half for patch (or all available patch when shorter). Missing/mismatched/ambiguous boundaries, empty or unrecognizable patches, and paths too long for that allocation retain the bounded raw prefix. This changes default diff rerank input only: ingestion, embedding/index bytes, IDs and schema stay unchanged; no reindex or additional GitHub/model calls are needed. It neither restores ingestion-truncated patches nor guarantees unequal scores or measured ranking improvement. Non-diff and `doc_context=matched` inputs retain their existing behavior.
- Workers AI requires every `contexts[].text` to be at least one character long (error 5006: "Length of '/contexts/N/text' must be >= 1 not met"). Candidates whose content is still empty at call time are filtered out of the rerank input; if 0 or 1 non-empty candidates remain the call is skipped entirely.
- Reranker input content is supplied from two sources. Candidates with a sparse (FTS5) hit carry their content inline. Dense-only candidates have no FTS row, so their content is backfilled from D1 `search_docs` in a single batched `vector_id IN (...)` query issued once per search — never a per-candidate fan-out. The acute case was a Japanese query before the nat index was segmented: FTS5 tokenization yielded zero BM25 hits, every candidate was therefore dense-only, and without this backfill the whole candidate set reached the reranker empty and the cross-encoder never ran. Segmentation removed that specific cause, but any candidate the sparse ranker misses still arrives without content, so the backfill remains required. A D1 failure during backfill is non-fatal: the search proceeds with whatever content is already available.
- `rerank_applied: true` is reported only when at least one candidate actually received a reranker score. An empty reranker result (no scorable content) is treated the same as a failure — fusion order stands and `rerank_applied` is `false`. The invariant is that `rerank_applied: true` always implies at least one non-null `rerank_score` in the response.
- The reranker processes at most 50 candidates per call — chosen as the join point between the Workers AI Free tier neuron budget (10,000/day) and industry median (50–75 candidates).
- bge-reranker-base is English-centric and not multilingual. Japanese issue/PR content may see degraded quality. This is observed at runtime; switching to `bge-reranker-v2-m3` or an external reranker (Voyage / Cohere) is tracked as a separate issue when needed. Note that the dense-only content backfill above makes the cross-encoder *run* on Japanese queries; it does not make the model multilingual, so ranking quality remains a separate axis.
- On reranker call failure or unexpected response shape, the system falls back gracefully to the post-filter (RRF) order and reports `rerank_applied: false`.

Cost estimate:

- Workers AI public pricing: bge-reranker-base = 283 neurons/M tokens.
- Per-search estimate: ~7.5 neurons (query 30 tokens + 50 candidates × 500 avg tokens, embedding included).
- Free tier (10,000 neurons/day) supports ~1,300 searches/day at this rate.
- Actual neuron usage is read from a `usage` field on the response when present and reconciled against the estimate. The field is not officially documented as of 2026-04, so absence is tolerated silently.

### Entity Aggregation

One underlying thing is indexed as several rows: a file is a `doc` row plus one `diff` row per commit that touched it, an issue is its own row plus one `issue_comment` row per comment, a PR is its own row plus its `pr_review` / `pr_review_comment` rows. They all compete for slots in the same `top_k` pool. Measured on the production index (2026-08-01, `top_k: 10`, rrf + rerank), roughly 6 of 10 slots held independent information; a `dense_only` probe put 3 of 5 slots on one file.

Keeping the diff rows indexed is deliberate — they are the judgment history, and storing changes as commit diffs is what keeps the index small — so the collapse happens at the presentation stage (after fusion, rerank and time sort; before the trim), not in the index.

**What counts as one entity.** The entity is the *referent* a row points at, never the *event* that produced the row.

| rows | key | collapse |
|---|---|---|
| a file's `doc` row + its `diff` rows across commits | `file:{repo}:{doc_path ?? file_path}` | yes |
| an issue + its `issue_comment` rows | `thread:{repo}:{number}` | yes |
| a PR + its `pr_review` / `pr_review_comment` rows | `thread:{repo}:{number}` | yes |
| different files touched by one commit | — | **no** |
| an issue and the PR that closes it | — | **no** |
| the same source file copied into another repo | — | **no** |

Collapsing versions of one referent cannot hide an independent thing, because the number of referents is unchanged. Collapsing by event would: one commit touches several distinct files, and folding them into a single slot hides files that are genuinely independent. So the key carries the path and not the commit SHA, and an issue and the PR that closes it stay two entities — they are one unit of work, but the `Closes #N` link that would join them is not in the index, and putting it there is an index-side change.

Cross-repo duplication (the same Li+ source file copied into every user repo's `.claude/`) is out of scope: deciding those are one entity needs either a content hash in the index or a path-normalizing heuristic — the first is an index change, the second folds genuinely different files, and a stale copy's difference is itself information.

`wiki_doc` and `release` rows have exactly one row per referent, so they key on the row identity and never collapse.

**Representative.** The highest-ranked row of the group after fusion / rerank / time sort — the newest version is *not* pinned. This is what keeps "when did this change" answerable: for such a query the relevant old `diff` ranks top, so it is the row that survives. Pinning the newest version would delete the answer.

**Response shape.** `top_k` counts entities, so a caller asking for 10 gets 10 independent entities. A representative that absorbed other rows carries one additional field; the collapsed rows are referenced, never dropped:

```json
{
  "...": "(the representative's existing fields)",
  "same_entity": {
    "count": 3,
    "others": [
      { "type": "diff", "url": "...", "updated_at": "...", "score": 0.0161, "commit_sha": "601aa38" }
    ]
  }
}
```

`count` includes the representative, so it is at least 2. The field is present only when at least one row was collapsed, and it is additive — a client that ignores it sees the pre-aggregation shape.

### Fusion mode toggle

`search` accepts a `fusion` parameter:

- `rrf` (default) — combine dense and sparse via RRF.
- `dense_only` — query Vectorize only (debugging, semantic-heavy queries).
- `sparse_only` — query D1 FTS5 BM25 only (debugging, exact-term / identifier queries).

**Literal-query hint (`hint`, issue #251).** When `fusion` is omitted and the trimmed search-mode query is one literal token, the response carries `hint: { reason: "literal_query", suggest: { fusion: "sparse_only" }, message }`. A literal token is exactly one of: `#N` (`#` followed by ASCII digits), ASCII digits only, or a 7-40 character hex string (case-insensitive) containing at least one digit. Anything else — several tokens, a token with surrounding words, a hex-letters-only word such as `defaced` — gets no hint. An explicit `fusion` (including `rrf`), scan mode and stored-content fetch never carry it. The field is guidance only: result count, order, scores and the default fusion are the same as an explicit `fusion: "rrf"` call. The default rrf call is the worst presentation for a literal query: the exact match can sit at sparse rank 1 while dense-side neighbours that do not contain the token share the result set, so a caller reads past it; `sparse_only` on the same query separates the match from the rest by orders of magnitude. The tool description carries the matching use-to-parameter line (exact string -> `fusion: "sparse_only"`). The `fusion` input schema declares no `default` so that an omitted value stays distinguishable from an explicit `rrf`; the handler resolves omission to `rrf`.

`search` also accepts a `rerank` parameter:

- `true` (default) — re-score the RRF-fused candidates with bge-reranker-base.
- `false` — skip rerank (faster, no Workers AI rerank cost; recommended for short-identifier queries where lexical match is already decisive, or for debugging).

The retrieval layer is intended to recover working state, not merely keyword matches. The 3-tier design lets sparse cover BGE-M3's weak regime (short identifiers, SHA prefixes, proper nouns), RRF maintains recall across both rankers, and the cross-encoder lifts precision on the surviving candidates.

## MCP Tools

The retrieval entry point is `search`. #104 / #105 consolidated the former four tools into `search_issues`, renamed to `search` in #126. Modes are expressed through parameter sets so related retrieval use cases share one tool.

- `list_recent_activity` was absorbed into activity scan: an empty or omitted `query`, `sort` (`updated_desc` / `created_desc`), and `since` / `until`.
- `get_doc_content` was absorbed into `include_content`, which inlines file content for doc / wiki_doc results.
- `get_issue_context` live issue / PR aggregation was retired. `search` serves uses that can rely on indexed snapshots; callers needing current GitHub state use `gh` or webhook MCP. `search` does not promise to reproduce live aggregation of linked PRs, branches, CI, sub-issues, or related releases.

These former tools are no longer exposed. The current tool surface also includes `memory_history`, `record_source_use`, and `record_outcome` for feedback; their contracts are defined in [Search Feedback Memory](2-feedback-memory.md).

### `search`

Purpose:

- **3-tier hybrid search** (dense + sparse BM25 → RRF fusion → cross-encoder rerank) over issues, pull requests, releases, documentation, and commit diffs
- use `type: "diff"` to retrieve judgment history (including deleted files and non-`.md` extensions)

Parameters:

- `query` optional — empty or omitted selects activity scan when `vector_ids` is absent
- `repo` optional
- `state` optional
- `labels` optional
- `milestone` optional
- `assignee` optional
- `type` optional
- `top_k` optional
- `fusion` optional — `rrf` (default) / `dense_only` / `sparse_only`
- `rerank` optional — `true` (default) / `false`
- `sort` optional — `relevance` / `updated_desc` / `created_desc` (default: `relevance` in search mode, `updated_desc` in scan mode). With a nonempty `query`, `created_desc` orders by update time
- `include_content` optional — inline live doc / wiki_doc content (default false)
- `since` / `until` optional — half-open time window `[since, until)`
- `cursor` optional — in scan mode, the `next_cursor` of the previous response; reads the page after it
- `vector_ids` optional — stored-content fetch; see below

Returns:

- ranked matches with repository, type, state, labels, milestone, assignees, URL, and RRF fused `score`
- `vector_id` on every search-mode result (and on every `same_entity.others` entry) — the row's index key and the handle `vector_ids` takes. Scan-mode rows carry none
- additional debug fields per result: `dense_score`, `sparse_score`, `dense_rank`, `sparse_rank`, `rerank_score` (null when rerank disabled or when graceful fallback engaged)
- `same_entity` on results that absorbed other rows of the same entity (see Entity Aggregation); `top_k` counts entities, not rows
- top-level metadata: `fusion`, `dense_candidates`, `sparse_candidates`, `rerank_requested`, `rerank_applied`, `filters_unmatched`
- `hint` (search mode, only for a literal-token query with `fusion` omitted) — see Literal-query hint under Fusion mode toggle

**Unmatched filters (`filters_unmatched`).** `repo` takes the full slug (`owner/repo`) and matches exactly — on the dense side as a Vectorize metadata `$eq`, on the sparse side as `d.repo = ?`. `path_prefix` selects doc rows whose repository-relative path begins with the named directory prefix. A bare repository name or a path prefix that selects no doc row therefore produces a response shaped exactly like a genuine zero-hit search. `filters_unmatched` separates the two: it is always present in search and scan modes, `[]` means no mismatch was confirmed (probe failure does not prove a match), and a listed name means that filter's population is empty — the value is wrong, not the query. The tool description tells the caller when to pass `repo`: whenever the question is about a known repository, since without it a near-duplicate from another repository can rank first, and to leave it unset only when the question spans repositories. The default stays unfiltered so cross-repository questions keep working.

The distinction is worth a field because agentic multi-step search inverts the cost of a silent zero. In a single search a zero is a dead end the caller inspects; in a search loop it is a normal intermediate result ("nothing down this angle") that the caller consumes and moves past, so the mis-specified filter never surfaces and one query out of the budget is spent on a false negative.

The checks are existence probes run only when the candidate set is empty — a non-empty candidate set already proves the filters matched, so the extra reads stay off the hot path. The repository probe runs first. When it succeeds, the path probe checks doc rows inside that repository; a bad repository therefore reports `repo` without falsely blaming the path that may be valid elsewhere. A failed probe reports nothing rather than asserting a mismatch it did not observe. Resolving a short repository name to a full slug is deliberately out of scope — that needs an ambiguity design for a name matching several repositories.

**Scan mode (empty query).** Vectorize / FTS5 / reranker are skipped and the result set is aggregated from the structured store's recency endpoints. `since` / `until` and document `path_prefix` are pushed down to the store, so a window returns matching rows whenever it holds them, however far back it sits and however many newer documents exist outside the prefix. `since` defaults to 7 days before `until` (before now when `until` is omitted), so an `until`-only query does not degenerate into an empty window above its own ceiling.

**Document path prefix.** `path_prefix` is valid only with `type: "doc"`. It names a repository-relative directory, must end in `/`, must not begin with `/`, contain backslashes, NUL, empty segments, or `.` / `..` segments, and must fit in 64 UTF-8 bytes because Vectorize indexes only that prefix of string metadata. Dense and sparse retrieval use the same half-open lexical range over `doc_path`; scan mode pushes the range into the doc store query and verifies `startsWith` on returned rows. Fetch mode continues to ignore it because `vector_ids` names rows directly.

Scan mode probes `repo` only when no candidate rows were collected and the scan sources completed. Its existence probe reads all eight structured-store source tables, without time, type, path, or other filters; it does not use `search_docs`. An existing repo outside the window or selected type therefore returns `filters_unmatched: []`. Failed or malformed probes add no mismatch. Scan mode does not probe `path_prefix`.

Scan mode folds rows of the same entity too, counting `top_k` in entities, and adds two top-level fields, `truncated` and `next_cursor`. `truncated` is true when the window holds more rows than the response carries — an endpoint filled its row cap, the merged rows were cut at the `min(top_k * 5, 100)` one page folds, or the merged set held more than `top_k` entities. This is what tells a caller that zero results means "no such rows" rather than "the read stopped short": walk backwards by re-issuing the scan with the same parameters and `cursor` set to `next_cursor`, until it is `null` (`created_desc` cannot be walked, and always gives `null`). A response for which one source could not be read carries `incomplete: true` and `next_cursor: null`; repeat that same call. A gap-hunting tool that cannot separate those two answers reports absent rows that exist and misses rows that do not, which is how #178 was mis-diagnosed twice in one day.

**Stored-content fetch (`vector_ids`).** Pass the `vector_id` values carried by earlier results and the tool returns the body text the index already holds for those exact rows. Every indexed type is covered — `issue`, `pull_request`, `issue_comment`, `pr_review`, `pr_review_comment`, `release`, `diff`, `doc`, `wiki_doc` — where before only `doc` and `wiki_doc` had any path to a body at all, so locating something with `search` and then reading it cost a second round trip through `gh` or grep. The text is read from D1; no GitHub API call is made, and the subrequest budget is untouched.

This is a mode, not a tool. Four tools were consolidated into `search` in #104 / #105, and a dedicated body-fetch tool would be the removed `get_doc_content` returning under a new name; the consolidation's own design intent was that modes are expressed by the parameter set, so this one is too. Precedence is `vector_ids` → empty `query` → hybrid search. Metadata filters do not apply in fetch mode: the rows are named by the caller, not selected by the server.

What comes back is the index's copy of the body — the embedding input, truncated by the ingest pipeline at 8000 characters — and not the live source. Inlined text carries no mark of which it is, so the shape states it: the response carries `content_source: "index"` and `content_max_chars`, and each row carries `content_chars` plus `content_truncated`. The flag is read off the length rather than recorded at ingest, so a body whose natural length is exactly the ceiling reports as truncated; that error direction costs one needless re-read, while the other direction would pass a prefix off as a whole document.

Ids are carried by search-mode results only — scan mode reads the structured store, whose rows have no index key. Unknown or stale ids are listed in `not_found` and the remaining rows still return. Partial success is the contract rather than a convenience, because `vector_id` is explicitly a handle for reaching a row in the result set it arrived in — not a durable identifier. The id scheme has been migrated once already (`src/pipeline/legacy-vector-id.ts`), so a caller replaying an old id must still get the rows that are live.

`include_content` is a separate axis and stays unchanged: it re-reads whole files from the GitHub contents API (and `raw.githubusercontent.com/wiki`) because a doc needs its full text, and its 5-row cap exists to bound that API fan-out. Fetch mode reads D1 and is bounded by the ids the caller listed (max 50 per call, mirroring the `top_k` ceiling). Same word, different source and different bound — one flag over both would be one guarantee over two behaviors.

Out of scope: the stored text is the embedding input, so one 8000-character limit currently serves both embedding and retention. Giving the FTS side an untruncated body is the root-level shape, but it requires re-indexing existing rows. Fetch mode returns what the index already holds.

## Authentication

Authentication uses a GitHub App with OAuth 2.1.

Requirements:

- authenticate the MCP client user
- access repositories through the installed app
- use GitHub tokens for API reads
- reuse a cached Dynamic Client Registration only when its registered redirect
  URI set covers every localhost callback URI requested for the current OAuth
  flow; otherwise register a replacement client before authorization
- admit only active members of one organization, at sign-in and at every refresh

### Worker GitHub reads (issue #309)

The Worker's own GitHub reads (the cron poller, the push webhook, and the admin
repair endpoints) use a token that belongs to the organization, not to a person, so
that losing a personal account does not stop indexing.

| Item | Requirement |
|---|---|
| Token | Installation token of an organization-owned GitHub App. The Worker signs an App JWT (RS256, WebCrypto) and exchanges it at `POST /app/installations/{id}/access_tokens` |
| Settings | `GITHUB_APP_ID` and `GITHUB_APP_INSTALLATION_ID` in `[vars]` (not secret). `GITHUB_APP_PRIVATE_KEY` is a Worker secret; the PKCS#1 PEM GitHub issues works unconverted, and so does PKCS#8 |
| Key not registered | Reads use `GITHUB_TOKEN`, as before this issue |
| Key registered, token unavailable | The failure is logged and the read fails. No fallback to `GITHUB_TOKEN`. A blank or unreadable key and missing IDs count as unavailable. A cron invocation ends after one failed request, before any repository; the wiki cron reads no GitHub API and is not affected. A push webhook or admin call fails per read as it does on a GitHub error |
| Cache | Memory of the isolate only, reused until 5 minutes before expiry (tokens last one hour). Never written to KV, D1, a Durable Object, a log, or a response |
| Subrequests | At most one successful token request per invocation, counted in the run budget. A failed one takes the place of the read it was for |
| Out of scope | MCP tool calls read GitHub with the signed-in user's OAuth token. Admin endpoint authentication stays an exact match on the `GITHUB_TOKEN` header, with no dedicated secret (issue #286) |

GitHub answers these lists with `Vary: Authorization`, and the same list returned
different ETags with and without a token (observed 2026-11-30; two installation tokens
were not compared). A stored ETag may therefore stop matching when the token renews.
That costs a full response where a 304 was possible. The budgets already count the full
path, and the retry rules do not depend on a 304.

### Bridge OAuth recovery (issue #250)

The local bridge reads shared token storage on each credential request, including
updates made by another bridge process. A token rejected with 401 or a failed
refresh must not be reused unchanged from memory or disk in that process. Valid
existing credentials remain usable. Concurrent calls share one authorization
attempt; a pending call returns promptly and a later call observes completion,
failure, or the five-minute timeout without an unhandled promise rejection.
The callback page reports success only after token exchange and storage succeed.
Errors and logs must not expose tokens, codes, state, verifiers, or authorization
URLs. This changes neither MCP protocols nor search semantics.
New token records retain their issuing client ID for refresh even when another
process replaces shared client registration; legacy records use that registration
as a fallback. Token and registration writes replace complete files atomically.

### Client ID Metadata Documents (issue #299)

The Worker accepts a URL-form `client_id` as a Client ID Metadata Document (CIMD,
draft-ietf-oauth-client-id-metadata-document-02; MCP 2026-07-28 client-registration)
through `clientIdMetadataDocumentEnabled` of `@cloudflare/workers-oauth-provider`,
and advertises `client_id_metadata_document_supported: true`. Dynamic Client
Registration stays: `registration_endpoint`, `/oauth/register`, a registered
client's lookup and its grants do not change, and removing DCR is out of scope.

The library requires the `global_fetch_strictly_public` compatibility flag and
without it neither advertises nor accepts CIMD. The flag applies to every global
`fetch()` of the Worker: a request to the Worker's own zone goes through Cloudflare's
front door instead of straight to the origin. All other outbound hosts are GitHub's
(`api.github.com`, `github.com`, `raw.githubusercontent.com`), and a test fails when
a new host appears in `src/`.

Division of responsibility on a URL-form `client_id`:

| Check | Done by |
|---|---|
| https, non-root path; fetch; 5 KiB cap (declared and actually read); `client_id` equals the URL; `redirect_uris` non-empty; redirect URI validation; `token_endpoint_auth_method` limited to `none` / `private_key_jwt`; no URL inside the document is fetched | library |
| 10 s timeout up to the response headers | library |
| Bound on the whole fetch including the body: 15 s | Worker (`withClientMetadataDeadline`), on authorize, callback and token |
| 10 calls per minute per `CF-Connecting-IP` across authorize, callback and token, then `429` with `Retry-After: 60` (`src/rate-limit.ts`). Calls naming the Worker's own document, a registered `client_id`, or a URL refused for its shape are not counted | Worker (`clientMetadataGate`) |
| No userinfo, fragment, dot segment (`%2e` included), whitespace, control character or backslash; at most 2048 characters; default port only; host is a DNS name, not an IP literal, a single label or a special-use name. Nothing is fetched otherwise. Also applied at the callback, before completion fetches the document again | Worker (`isFetchableClientIdUrl`) |
| `client_name` present, `token_endpoint_auth_method` is `none`, `authorization_code` grant and `code` response type declared | Worker at authorize (`isUsableMetadataClient`) |
| Any failure at authorize or callback answers `400 invalid_client` with one description, at the token endpoint `401 invalid_client`, so the endpoint does not report why a URL failed | Worker |
| A grant is not revoked by a later login on the same document URL, since every installation shares it (`revokeExistingGrants: false`). A registered client keeps the default | Worker |

The limit is per isolate, so it is not consistent across Workers instances: requests spread over many IPs or isolates pass it, and a global limit needs Cloudflare Rate Limiting rules. It counts calls, not fetches (an authorize can cause two), and it cannot see `cf.cacheEverything` hits. There is no negative cache: draft section 5.2 forbids caching errors and invalid documents, and a caller choosing the URL would miss one anyway by changing the path.

Known gaps in the library's fetch, none closable without replacing it:

- Redirects are followed (default `fetch`), and any 2xx counts as success. draft section 5
  says MUST NOT follow and only 200. The document must still name the original URL.
- No check that the address is not special-use (draft section 8.6). The Worker relies on
  the flag and on the absence of any private network behind it; a DNS name resolving to
  a special-use address is not rejected by this code.
- Caching is `cf.cacheEverything`, which is not limited to valid documents (draft
  section 5.2 forbids caching errors and invalid documents). A corrected document may
  take the cache's lifetime to be seen.
- No Content-Type check, `client_secret` in a document is ignored rather than refused,
  and `grant_types` is not enforced at the token endpoint.
- A loopback redirect URI matches on any port (RFC 8252 section 7.3, also applied to
  `localhost`), which is looser than the exact match of draft section 4.2.

The bridge's document is served by the Worker at `GET /oauth/client-metadata.json`, so
its `client_id` is `<issuer origin>/oauth/client-metadata.json`. Compared with hosting it
on the repository or GitHub Pages, it needs no external setup or host in the login and
refresh path, follows the Worker's own version, and works on a self-hosted Worker. The
library has no hook for local resolution, so the Worker fetches its own URL through the
front door, once per authorize-side lookup and per token request.

`redirect_uris` is `["http://127.0.0.1/callback"]`: the bridge's listener binds
`127.0.0.1` on an ephemeral port, which a static document cannot enumerate, and the
`localhost` form is never sent, so it is not declared. This depends on RFC 8252 port
handling and would not satisfy an authorization server applying draft section 4.2
literally. The bridge only uses this document against the Worker that serves it.

The bridge selects a client as follows:

1. When metadata advertises `client_id_metadata_document_supported: true` and `issuer` is
   https, it sends that authorization request once with `redirect: "manual"` before opening
   the browser, because a browser flow cannot observe a refusal. A 302 selects the document.
2. Otherwise, or on any other answer or error, it falls back to DCR and `oauth-client.json`.
3. The token record stores the issuing `client_id` and refresh sends that one, so a
   registered record keeps refreshing with its registered client and a record without
   `client_id` uses `oauth-client.json`. Using the document does not touch that file.

A failed document fetch during refresh answers `invalid_client`, which the bridge handles
as any failed refresh: a new browser flow, on which step 1 runs again.


### Consent and signed state (issue #302)

Anyone can register a redirect URI (DCR) or name one in a document (CIMD), and GitHub
sends a user who has already authorized the GitHub App straight back to the callback
without showing anything. Before this change, opening an `/oauth/authorize` link was
therefore enough to deliver an authorization code to any registered redirect URI
(reproduced on production on 2026-11-29, see the issue). The fix puts a page of this
Worker between the request and GitHub, and binds `state` to the browser that saw it.

Flow:

1. `GET /oauth/authorize` validates the request as before: library parsing and, for a
   URL-form `client_id`, the checks in the table above. No client, or a registered client
   with an unknown or missing redirect URI, answers `400 invalid_request`. A valid request
   answers `302` to `GET /oauth/consent?request=<token>`, never to GitHub.
2. `GET /oauth/consent` shows the client name, marked as supplied by the client and not
   verified; the `client_id` host for a URL-form client; and the redirect URI host, with
   the full URI under it. A loopback redirect (`localhost`, `*.localhost`, `127.0.0.0/8`,
   `[::1]`) carries a warning that the authorization goes to a program on this computer
   (MCP 2026-07-28 security considerations, Localhost Redirect URI Risks; draft section
   8.5). A web redirect carries a warning naming the host, and a non-http(s) scheme names
   the scheme.
3. `POST /oauth/consent` with `decision=approve` sends the browser to GitHub. Any other
   decision redirects to the client's redirect URI with `error=access_denied` and the
   client's `state` (RFC 6749 section 4.1.2.1), without a code.
4. `GET /oauth/callback` accepts only a `state` signed at step 3 for the same browser. It
   refuses anything else with `400 Invalid state parameter`, before the GitHub code is
   spent.

Token and binding:

| Property | Value |
|---|---|
| Format | `v1.<base64url JSON payload>.<base64url HMAC-SHA256 over "v1.<payload>">` |
| Key | HKDF-SHA256 from `GITHUB_CLIENT_SECRET`, info `github-rag-mcp oauth state v1`. No new secret. Rotating the GitHub client secret invalidates only flows in progress |
| Payload | Kind (`consent` for the page's token, `github` for the GitHub `state`; neither is accepted as the other), SHA-256 of the browser cookie, expiry 10 minutes from each step, the parsed authorization request, and on the consent token the client name for display |
| Browser cookie | `__Host-github-rag-mcp-oauth`, 32 random bytes, `Secure; HttpOnly; SameSite=Lax; Path=/`, `Max-Age=3600`, set again at each step. An existing value is reused, so concurrent flows in one browser all complete. `Lax`, because GitHub returns to the callback as a cross-site top-level GET |
| Server-side state | None. Nothing is written before completion creates the grant |

The consent page is served with `Content-Security-Policy: default-src 'none'; style-src
'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`,
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`; the redirects of steps 1
and 3 carry the last two as well. A cross-site form post carries no `SameSite=Lax`
cookie and so fails the binding, and framing is refused against clickjacking.
`form-action` is not set: browsers apply it to the redirect after the post, which goes
to GitHub or to the client's redirect URI.

Not covered:

- A user who approves a page naming an attacker's host still sends the code there. The
  page is the defense; the client name is chosen by the client and is labeled so.
- Approval is asked on every authorization. No earlier approval of a client is remembered.
- A flow in progress across the deploy carries the old unsigned `state` and is refused at
  the callback once; signing in again works. Existing grants, tokens and registered
  clients are unaffected.
- The callback still applies the CIMD gate of the table above, because completion fetches
  the document again and that fetch counts.

Authorize still answers `302` to an accepted request, so the bridge's probe (step 1 of
the client selection above) reads acceptance as before, and bridges already released keep
selecting the document. The probe does not follow the redirect; it receives the cookie and
discards it. Cancel on the consent page reaches the bridge as `error=access_denied`, which
it reports as a failed authorization.

### Sign-in limited to organization members (issue #320)

Only active members of one GitHub organization can sign in. Membership decides; no
list of account names is kept.

| Item | Requirement |
|---|---|
| Organization | `LOGIN_ORG` in `[vars]`. Unset or blank: `Liplus-Project` |
| Question | `GET /orgs/{org}/memberships/{login}`, asked with the Worker's GitHub read token of the table above, not the user's. Admitted only on `state: "active"` with the signed-in numeric user id. With the installation token, the App needs the organization permission Members: read; with `GITHUB_TOKEN`, the token's owner must be an organization member and the token must read organization membership |
| Sign-in | Asked at `/oauth/callback` after the GitHub user is read, before any grant is created. A refusal redirects to the client's redirect URI with no code: `error=access_denied` for a non-member or a pending invitation, `error=temporarily_unavailable` when membership cannot be confirmed, with the client's `state`. The GitHub token just obtained is not kept |
| Refresh | Asked on every `refresh_token` grant, before the grant is touched. A non-member gets `400 invalid_grant`; an unconfirmed answer gets `503 server_error`. Neither rotates the refresh token, so a restored membership refreshes again with the same one. Grants issued before this change are checked from their next refresh; their access tokens run out within the one-hour access token lifetime |
| Fail closed | `404`, `state: "pending"`, another user id, and a login GitHub would not accept refuse as a non-member. Any other status, a network error, an unreadable body, no read credential, an unavailable installation token, or a `LOGIN_ORG` that is not an organization name refuses as unconfirmed, and the cause is logged |
| Out of scope | MCP calls on an access token already issued are not checked again until its refresh. A renamed login refuses until the user signs in again |

## Storage Rules

### Canonical memory surfaces

The canonical project memory remains in GitHub artifacts:

- issue bodies and labels
- pull requests and review state
- docs in the repository
- releases
- commit history (diffs)

The retrieval system indexes those surfaces. It does not replace them as source of truth.

### Update behavior

- webhook updates should be applied as soon as practical
- cron should reconcile any drift
- failed embeddings must remain retryable
- deleted issues / PRs / releases / docs must be removable from the semantic index (Vectorize), the sparse index (D1 FTS5) and the structured store
- commit diffs are append-only and are not part of the delete path

## Current Deployment Assumptions

- TypeScript codebase
- Cloudflare Workers runtime
- Vectorize for dense semantic search (dense side of hybrid retrieval)
- Cloudflare D1 for FTS5 BM25 sparse search (sparse side of hybrid retrieval; schema managed via migrations)
- Workers AI for embedding generation
- Durable Object / SQLite for structured state
- one deployment may track multiple repositories via `POLL_REPOS`

## Operational Constraints

### Worker invocation pressure

Workers AI calls per invocation are limited, so embedding work must be batched conservatively.

### Cron CPU pressure

Large initial syncs can exceed CPU limits, so pagination and resumable watermarks are required.

### Durable Object resets

Deployments may reset Durable Object state, so the system must recover by replaying from GitHub through webhook and cron paths.

### Free-tier hard stop (D1 / Vectorize / Workers AI)

Workers AI Free (10,000 Neurons/day), D1 Free, and Vectorize Free all specify that exceeding the free quota causes `operations will fail with an error` (hard stop). Overage billing only applies when the account is on a paid Workers plan. Because the managed AI Search product is not used, AI-Search-specific hard-stop uncertainty is out of scope here.

### Retry safety

If an embedding attempt fails, the state must remain detectable as incomplete so the next run can retry.

## Future Scope

Issue #275 の固定capture比較の契約は [Offline Abstention Replay (JA)](4-abstention-replay.ja.md) を参照する。既定検索の変更とreader効果の採用判断は含まない。

- stronger ranking and filtering behavior
- better multi-agent handoff retrieval
- better cross-repository state recovery

## Retrieval feedback memory (Issue #259)

Implement retrieval history, selected/validated/used records, retrieved/usage activation with a 3600-second half-life, and confirmed-only real-path reinforcement with receipt-based reversal atomically in one PR. Share and isolate by authenticated GitHub principal. Successful retrieval commits its trace atomically; memory/partial retrieval failures emit no trace and cannot accept feedback. History writes are enabled by default, keyword ranking is preserved, and use_memory changes only same-hop graph ordering. Save actual two-hop edges.

The APIs are `memory_history`, `record_source_use`, and `record_outcome`. [2-feedback-memory.md](2-feedback-memory.md) owns constants, bounds, source version identity, batch/idempotency, ledger, errors, migration 0008-before-deployment, historical backfill and bridge artifacts. Do not duplicate conversations, bodies or credentials. Claims of retrieval quality improvement require separate evaluation.

Issue #263: exclude canonical identity failures per source and pass valid sources to the existing atomic save. Preserve retrieval rows and order; return and persist partial-recording status, exclusion counts and reasons in settings. Distinguish all-unresolved from a genuine zero-hit search. Unresolved rows receive no source_id and cannot accept feedback. Exclude graph paths from reinforcement unless the origin, intermediates and terminal can be verified. Storage failures and incomplete retrieval continue to emit no trace.

Issue #263 investigation reproduces partial issue_comment.deleted teardown: retain DO canonical identity until both Vectorize and FTS deletions succeed. Index or DO deletion failure returns 503; no automatic retry is added. Causality for the remaining production row is unverified; [investigation](3-unresolved-source-investigation.ja.md) separates evidence from hypotheses. Production DB mutation, bulk repair, version updates and releases are outside this fix.

Issue #259 version contract: live inline doc/wiki uses the returned-text SHA-256 version and provenance separate from the index snapshot. Changed live text gets a different source ID even at the same index timestamp. Do not duplicate the body in memory.

## Wiki mirror

Every top-level `docs/*.md` is copied to the GitHub Wiki under the same name, so the wiki mirrors `docs/`. The documents under `docs/requirements/` are copied under the names listed in `docs/wiki/pages.tsv` (`requirements-<file name>`). The upper part of the wiki sidebar is copied from `docs/wiki/_Sidebar-head.md`; it links the existing Feedback Memory EN/JA pages and every nested page so release wiki navigation includes them. Links out of a nested document and links into one are written as absolute `https://github.com/Liplus-Project/github-rag-mcp/blob/main/...` URLs so they resolve from the wiki as well. A PR that adds, renames or removes a nested document updates `pages.tsv` and `_Sidebar-head.md` in the same PR.

## Release metadata consistency and publishing (Issue #261, #336)

The bridge package, lock root, MCP Bundle manifest and MCP registry npm versions are committed together in the PR before a release and must agree on every commit; CI checks the agreement before packing, and the release tag must equal the committed version. Nothing writes a version or rebuilds at publish: the release distributes, and npm receives, the MCP Bundle and npm tarball the candidate commit's CI built and the acceptance check matched by SHA-256. Preserve dependency versions, schemas, runtime constraints and Worker behavior. [Versioning and published artifacts](installation.md#versioning-and-published-artifacts) owns the affected fields and commands; [release-packaging](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.md) owns the CI artifact, the acceptance record keys and the publish workflow. npm publishing uses Trusted Publishing (OIDC) from `cd.yml` with a compatible pinned npm CLI and no npm token publishing path. [Publishing authentication](installation.md#npm-publishing-authentication) defines the publisher identity and verification boundary.

### Offline document-tail comparison (#279)

固定公開文書の後半発見を検討する opt-in sparse-only 実験は [Document Tail Replay](5-document-tail-replay.ja.md) の契約に従う。prefix8000 / fullbody / nonoverlap8000 の比較、入力・source hash、named target と exact literal source の別採点、静的rerank予算、節長分布を記録する。既定の検索・embedding・reranker・live索引は変更しない。


### Independent full sparse doc/wiki sources

Issue #284 adds a default-off storage/operator foundation; its contract is [Full sparse sources](6-full-sparse-sources.ja.md). It preserves the prefix corpus, default retrieval, graph and vector count. Matched retrieval remains #281.

The two sparse operator endpoints require an exact match between the `GITHUB_TOKEN` header and the existing Worker `GITHUB_TOKEN` secret, and return 401 when the secret is unset or empty. Dedicated tokens and Authorization bearer credentials are not accepted; GitHub source fetching uses the Worker GitHub read token (issue #309). Version repair and owner writes share a D1 batch guarded by the prefix revision, including default-off updates.
# Explicit matched document context (#281)

Legacy code/trigram prefix evidence is retained for both unprepared and prepared owners, with the same canonical metadata scope before LIMIT. No full code storage/index is added. The strict code arm uses the same rank constant and deduplicates to one vote per vector. Code-only prefix hits without a full natural-language position keep their base text with `code_only_prefix` rather than claiming a matched excerpt. Coverage is an earlier SELECT observation, not a guaranteed shared snapshot with the subsequent candidate batch.

Coverage total=0 means the metadata scope is empty; its status=complete (full=total) does not imply repository-wide preparation. A nonempty scope with no candidates instead means no term matches. Counts distinguish these cases.

`doc_context: matched` requires a nonempty query and doc/wiki_doc type; prefix and omission preserve existing retrieval. The canonical metadata scope separates current full owners from prefix-only owners before LIMIT. Strict precedes relaxed; independent corpus ranks use the same RRF constant and each vector contributes once. Coverage counts the scope before term matching. Unprepared tails cannot be searched; unavailable full retrieval falls back to every legacy prefix owner.

After postfilters, base text supply and nonempty checks, at most 50 candidates may resolve excerpts. Narrow snippets/version/bytes precede raw reads, with a 1 MiB raw request budget, 256 KiB raw / 512 KiB segmented / 1 MiB owner per source, batches of five and one position map at a time. Verified excerpts are contiguous original slices of at most 1400 UTF16 units, with exact path, source version, body/source/raw/excerpt hashes, saved segmentation equality, unique fragments and safe surrogate boundaries. The model and matched_context receive the same text; live include_content remains separate. Failed validation retains the prefix candidate and supplies a reason. Budgets are initial engineering limits, not measured Cloud CPU/heap guarantees. Storage, backfill, ingest enablement, graph and frozen corpora remain unchanged.
