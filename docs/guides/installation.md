# github-rag-mcp Installation Guide

Language: English | [Japanese](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md)

## Prerequisites

- Cloudflare account
- GitHub account with access to the target repositories
- Node.js 18+
- npm
- Wrangler CLI

Install Wrangler if needed:

```bash
npm install -g wrangler
```

## 1. Clone and install dependencies

```bash
git clone https://github.com/Liplus-Project/github-rag-mcp.git
cd github-rag-mcp
npm install
```

## 2. Log in to Cloudflare

```bash
wrangler login
```

## 3. Create Cloudflare resources

### 3.1 Vectorize index

```bash
wrangler vectorize create github-rag-issues --dimensions 1024 --metric cosine
```

### 3.2 Metadata indexes

Create metadata indexes before relying on structured filters.

```bash
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name repo
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name type
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name state
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name milestone
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
# Expanded label/assignee fields (stored for future Vectorize OR-filter support)
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_0
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_1
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_2
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_3
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name assignee_0
```

The ten-property Vectorize limit is fully allocated. `assignee_1` is still stored as metadata and used by the current post-filter, but it deliberately has no metadata index; `doc_path` uses that slot because path-prefix filtering must narrow dense candidates before ranking.

### 3.3 KV namespace

```bash
wrangler kv namespace create OAUTH_KV
```

Update `wrangler.toml` with the returned namespace ID.

### 3.4 D1 database (FTS5 sparse side of hybrid retrieval)

Create a D1 database for the BM25 / FTS5 sparse index.

```bash
wrangler d1 create github-rag-fts
```

Update `wrangler.toml` with the returned `database_id`:

```toml
[[d1_databases]]
binding = "DB_FTS"
database_name = "github-rag-fts"
database_id = "<paste-the-id-here>"
migrations_dir = "migrations"
```

Apply the initial migration (creates `search_docs` + the two FTS5 virtual tables):

```bash
wrangler d1 migrations apply github-rag-fts
```

For the first deploy against a brand-new D1 database, also run the same command with `--remote`:

```bash
wrangler d1 migrations apply github-rag-fts --remote
```

## 4. Create the GitHub App

Create a GitHub App for OAuth and repository access.

Recommended settings:

| Field | Value |
|---|---|
| Homepage URL | `https://<your-worker>.workers.dev` |
| Callback URL | `https://<your-worker>.workers.dev/oauth/callback` |
| Webhook URL | `https://<your-worker>.workers.dev/webhooks/github` |
| Webhook active | enabled |

Recommended repository permissions:

- Issues: read
- Pull requests: read
- Checks: read
- Commit statuses: read
- Contents: read
- Metadata: read

Organization permission, for the sign-in check below:

- Members: read

Subscribe to these events:

- Issues
- Pull requests
- Issue comment
- Pull request review
- Pull request review comment
- Push
- Release

Install the app on the repositories you want to track.

## 5. Configure secrets

Set these secrets in Cloudflare:

- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `GITHUB_TOKEN`
- `GITHUB_WEBHOOK_SECRET`
- `ADMIN_TOKEN` (see [Token for the admin endpoints](#token-for-the-admin-endpoints))

Example:

```bash
echo "<client-id>" | wrangler secret put GITHUB_CLIENT_ID
echo "<client-secret>" | wrangler secret put GITHUB_CLIENT_SECRET
echo "<github-token>" | wrangler secret put GITHUB_TOKEN
echo "<webhook-secret>" | wrangler secret put GITHUB_WEBHOOK_SECRET
```

`GITHUB_TOKEN` is the token the Worker reads GitHub with until the GitHub App below is configured.

### Token for the admin endpoints

Every admin endpoint (`/admin/*`) runs only when the `ADMIN_TOKEN` header exactly equals the Worker secret `ADMIN_TOKEN`. While the secret is unset or empty, they all answer 401. `GITHUB_TOKEN` and Authorization bearer credentials are not accepted. Use a random value made for this purpose only, never a GitHub token. A human performs these steps. Never put the value in chat, an issue, a commit, a configuration file or `[vars]`.

1. Make a random value and register it as the Worker secret, from the repository root. The commands leave it in the clipboard without printing it.

   ```powershell
   $bytes = New-Object byte[] 32
   [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   $adminToken = -join ($bytes | ForEach-Object { $_.ToString('x2') })
   $adminToken | npx wrangler secret put ADMIN_TOKEN
   Set-Clipboard $adminToken
   ```

   ```bash
   admin_token="$(openssl rand -hex 32)"
   printf %s "$admin_token" | npx wrangler secret put ADMIN_TOKEN
   printf %s "$admin_token" | pbcopy   # Windows: clip.exe / Linux: xclip -selection clipboard
   ```

   `wrangler secret put` can refuse for the reason given in step 4 of the next section.

2. Put the same value in the environment variable `ADMIN_TOKEN` of whatever calls the endpoints. Use a place that stores it encrypted, such as the environment variables of a Pullcept seat. A process already running does not see a new variable, so restart it.
3. Clear the clipboard and close the shell that made the value.
4. Check with a call that changes nothing, such as the `dry_run=true` below: 200 with the header, 401 without it.

Send the header by naming the variable, so that the value does not end up in the command line or its history:

```powershell
Invoke-RestMethod -Method Post -Headers @{ ADMIN_TOKEN = $env:ADMIN_TOKEN } `
  -Uri 'https://<your-worker>.workers.dev/admin/purge-repo?repo=owner/old-name&dry_run=true'
```

```bash
printf 'ADMIN_TOKEN: %s' "$ADMIN_TOKEN" | curl -X POST -H @- \
  'https://<your-worker>.workers.dev/admin/purge-repo?repo=owner/old-name&dry_run=true'
```

To replace the value, repeat the steps. The old value stops working as soon as the new one is registered, so callers get 401 until their variable is updated. If the value may have leaked, replace it at once. To close the admin endpoints altogether, run `npx wrangler secret delete ADMIN_TOKEN`.

### GitHub App for the Worker's GitHub reads

A personal token stops working when its owner loses access. To read GitHub as the organization instead, use the installation token of a GitHub App the organization owns. A human performs these steps. Never put the private key in chat, an issue, a commit, or `[vars]`.

1. In the settings of the organization-owned App, confirm the read permissions of section 4 and that it is installed on the organization.
2. Set `GITHUB_APP_ID` and `GITHUB_APP_INSTALLATION_ID` under `[vars]` in `wrangler.toml`, and deploy. They are not secret. The repository carries the values of the Liplus-Project deployment (App `liplus-rag-mcp-org`); replace them for your own deployment. The installation ID is the number at the end of the URL of the installation's settings page.
3. On the App settings page, under **Private keys**, choose **Generate a private key**. A `.pem` file is downloaded. No conversion is needed.
4. Register the file as the Worker secret, from the repository root. Pipe the file: the interactive prompt takes a single line.

   ```bash
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/downloaded.private-key.pem
   ```

   ```powershell
   Get-Content -Raw path\to\downloaded.private-key.pem | npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   ```

   `wrangler secret put` refuses while the newest Worker version is not the deployed one, which a build of an unmerged branch can cause. Deploy the main branch first, then run it again.

5. Delete the downloaded file.
6. Watch the next crons with `npx wrangler tail`: no `GitHub App installation token unavailable` and no `401`, and the watermarks advance.

From registration on, GitHub reads use the installation token only. If it cannot be obtained, the reads fail and the reason is logged; they do not fall back to `GITHUB_TOKEN`. To return to `GITHUB_TOKEN`, run `npx wrangler secret delete GITHUB_APP_PRIVATE_KEY`.

If a public repository outside the installation's selection turns out to be unreadable (404 or 403 in the log), add it to the installation's repositories.

### Who may sign in

Only active members of one GitHub organization can sign in, checked at sign-in and at every token refresh. The organization is `LOGIN_ORG` under `[vars]` in `wrangler.toml`; unset, it is `Liplus-Project`. Set it for your own deployment.

The check uses the Worker's GitHub read token above. With `GITHUB_APP_PRIVATE_KEY` registered, the organization-owned App needs the organization permission **Members: read**: in the App settings, under **Permissions**, set **Organization permissions > Members** to **Read-only**, then approve the updated permission on the organization's installation. Without the key, `GITHUB_TOKEN` must belong to an organization member and be able to read organization membership (`read:org` for a classic token, Members: read for a fine-grained one).

Until that permission is in place, every sign-in and refresh is refused: the check fails closed.

## 6. Configure variables

Set `POLL_REPOS` to a comma-separated list of repositories.

Example:

```toml
[vars]
POLL_REPOS = "owner/repo1,owner/repo2"
```

## 7. Deploy the worker

```bash
wrangler deploy
```

## 8. Verify the deployment

Check the following:

- OAuth callback works
- webhook deliveries return success
- cron runs appear in Cloudflare logs
- the MCP endpoint is reachable

Recommended verification flow:

1. Open the worker URL and complete OAuth.
2. Edit an issue in a tracked repository.
3. Confirm a webhook delivery reaches the worker.
4. Confirm the record appears in search results.

## 9. Re-index if metadata filtering was added later

If metadata indexes were created after vectors already existed, reset stored hashes so the next cron run re-embeds everything.

Inspect an existing deployment before changing its metadata indexes:

```bash
wrangler vectorize list-metadata-index github-rag-issues
```

If `doc_path` is already listed, no index mutation is needed. If it is absent and fewer than ten properties are listed, create it without deleting anything:

```bash
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
```

Only when all ten slots are occupied **and** `assignee_1` is actually listed, replace that unused future-filter slot:

```bash
wrangler vectorize delete-metadata-index github-rag-issues --property-name assignee_1
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
```

If all ten slots are occupied but `assignee_1` is not listed, choose another unused future-filter index deliberately; do not delete a production pre-filter by assumption.

Vectors upserted before `doc_path` was indexed are not path-filterable. Reset each existing repository whose old docs must support `path_prefix`; a new fixed corpus added after the metadata index exists needs no historical re-index.

Admin endpoint:

```text
POST /admin/reset-hashes?repo=owner/repo
```

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

It covers every type in the repository (issues / PRs, releases, comments, reviews, docs, Wiki, commit diffs) and re-embeds all of it. The full-text rows disappear at once, and later crons bring them back within their per-run caps. Commit diffs walk back at most 5 commits an hour, so a repository with a long history takes days. Meanwhile vector search keeps its existing rows.

### When a repository is renamed

The index is keyed by the repository name, so the new name is ingested from scratch.

1. Change `POLL_REPOS` to the new name and deploy.
2. Remove what the old name left. This cannot be undone, so check the counts with `dry_run=true` first. Repeat until the response has `done: true`.

```text
POST /admin/purge-repo?repo=owner/old-name&dry_run=true
POST /admin/purge-repo?repo=owner/old-name
```

## 10. Replay a commit-diff period (gap backfill)

If commit diffs are missing for a period — an older poller version dropped them, or a commit keeps failing and holds the watermark — rewind the diff poller watermark. The next `:30` cron re-covers the period from `since`, walking it oldest-first without skipping.

Admin endpoint:

```text
POST /admin/diff-watermark?repo=owner/repo&since=2026-07-06T00:00:00Z
```

Parameters:

- `repo` — `owner/repo`, must be listed in `POLL_REPOS`
- `since` — any parseable timestamp; stored as the watermark the next run resumes from
- `phase` — `forward` (default) rewinds `diffs:{repo}`; `backfill` moves `diffs_backfill:{repo}` (used to release a stalled historical walk)

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Operational notes:

- catch-up rate is bounded on two axes per repo per cron run: 5 commits, and a per-phase file budget derived from how many repos `POLL_REPOS` holds (~18 files each at six repos). At the hourly `:30` trigger that is ~120 commits/day where commits are small, and slower where they are file-heavy — a commit larger than the budget is split across runs and its watermark holds until the last of its files is indexed. A multi-week gap takes several days to drain
- the `{repo} diffs: ... [processed=.., partial=.., failed=.., deferred=..]` log line separates the three: `partial` is a commit mid-split, `deferred` is one this run never reached, and neither is an error
- new commits are unaffected while a replay is in flight: the webhook path indexes them in real time
- upserts are idempotent on `(repo, commit_sha, file_path)`, so re-covering an already-indexed period is safe
- verify progress with the `{repo} diffs: forward [...]` line in the worker logs, or by searching `type: "diff"` for the period

## 11. Re-segment the full-text index after applying migration 0006

Migration `0006_fts5_segmented_nat_index.sql` adds the `content_fts` column and seeds it with a copy of the raw content. The actual word segmentation only exists in JavaScript (`Intl.Segmenter`), so rows indexed before the migration stay unsegmented until this endpoint walks them. Until it finishes, Japanese phrase queries keep returning zero sparse candidates for those rows.

Run it once after applying the migration. Rows indexed after the deploy are already segmented by the ingest path.

Order the upgrade as **apply migration → deploy the worker → run this backfill**. Between the migration and the deploy, the still-running previous version writes no `content_fts`, so rows it indexes in that window land in the v3 index as empty text; the backfill rewrites them from the raw `content`, so the window heals itself. The reverse order does not work: a worker deployed before the migration hits `no such column: content_fts` on every upsert.

Admin endpoint:

```text
POST /admin/backfill-fts-segments
```

Parameters:

- `repo` — optional `owner/repo` filter; omit to walk every repository
- `cursor` — `rowid` to resume from (default `0`); pass back the `nextCursor` of the previous response
- `limit` — rows per call, `1..200` (default `50`)

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Response:

```json
{ "repo": null, "cursor": 0, "limit": 50, "scanned": 50, "updated": 41, "nextCursor": 812, "done": false }
```

Operational notes:

- call it repeatedly, feeding `nextCursor` back in, until `done` is `true`
- safe to restart from `cursor=0` at any point: a row whose segmentation already matches is skipped without a write, so a re-run of a finished backfill reports `updated: 0`
- each call issues at most two D1 operations, so an interrupted run never leaves a half-written batch
- verify with a Japanese phrase query in `fusion: "sparse_only"` mode — `sparse_candidates` should be non-zero

## 12. Index a wiki without waiting for the cron

The `:45` wiki cron walks a bounded number of pages per run and resumes from a stored cursor, so a deep wiki reaches full coverage in ceil(pages / 20) hours. Use this endpoint when that is too slow — a freshly connected repository, a bulk wiki import, or a coverage repair after a poller fix.

Admin endpoint:

```text
POST /admin/backfill-wiki?repo=owner/repo
```

Parameters:

- `repo` — `owner/repo`, must be listed in `POLL_REPOS`
- `limit` — raw-content fetch attempts per call, `1..40` (default `20`)
- `cursor` — page slug to resume after; omit to continue from the stored cursor, or pass empty (`cursor=`) to restart from the head of the enumeration (which restarts the lap there too)

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Response:

```json
{ "repo": "owner/repo", "pages": 77, "fetches": 20, "subrequests": 137, "visited": 20,
  "embedded": 18, "skipped": 2, "failed": 0, "inconclusive": 0, "removed": 3,
  "orphansDeferred": 5, "orphansWithheld": 0,
  "startCursor": "", "nextCursor": "current-architecture-as-concession",
  "lapAnchor": "", "wrapped": false, "enumerated": true, "exhausted": false,
  "done": false }
```

Operational notes:

- call it repeatedly until `done` is `true`; it shares the cron's cursor, so the two advance one another rather than fighting
- `done` (= `wrapped`) means the cursor completed a lap of the enumeration, not that one call covered every page. A wiki with more `pages` than `limit` cannot finish in one call; the lap closes after `ceil(pages / limit)` calls — 4 for a 77-page wiki at the default `limit=20` (issue #188)
- `lapAnchor` is the slug the current lap started after (`""` = the head of the enumeration). The lap runs from the page after the anchor around to the anchor itself, so `lapAnchor` plus `nextCursor` shows how far the lap has come
- `enumerated: false` means the `/wiki/_pages` scrape failed — nothing was indexed and, deliberately, nothing was reaped; retry rather than treating it as an empty wiki
- `orphansDeferred` counts reap candidates the call never reached, because it hit either the per-run delete cap or the per-run probe cap; keep calling until it reaches 0. A candidate that was reached and withheld is reported by `orphansWithheld`, not here — the two budgets are separate so a withheld candidate cannot spend a delete slot and stall the real deletions ordering behind it (issue #197)
- `fetches` may exceed `limit` by up to 3 on a call whose *first* page needs more candidates than the budget allows. Probing a page is up to 4 attempts (two filename candidates x `md` / `markdown`), and a probe cut short mid-list is not an observed result, so the walk would otherwise re-probe that page on every call without ever moving the cursor. The first page of each call is therefore allowed to finish its candidate list; every page after it stops at the budget (issue #192)
- `failed` counts pages whose every filename / extension candidate answered an **observed** 404. `inconclusive` counts pages whose probes *threw* instead of answering, so absence was never observed — a network error, or subrequest exhaustion. The two were reported as one under the literal "all candidates 404", which is how pages that were present read as missing (issue #248). A non-zero `inconclusive` is a signal about the run, not about the wiki; the page is retried on the next lap
- `subrequests` is what the call spent, counted as the run budget counts it: external and internal requests together (see [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-2 and "Run budget" in [Ingestion architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.md)). Each call has its own run budget, and stops before a page that no longer fits with the cursor before it, so a call over many changed pages may end below `limit`; call again to continue
- `exhausted: true` means the invocation ran out of subrequests during the call. The walk stopped there with the cursor unmoved and the reap was skipped, so nothing was recorded as failed or deleted on unverified evidence; call again to continue. On the cron path this ends the whole run and defers the remaining repos untouched (issue #248)
- `orphansWithheld` counts reap candidates whose content still served (or whose existence probe could not conclude), so the delete was withheld. Non-zero means the `_pages` scrape came back **short of the live wiki** — the pages themselves are intact and were protected, but the enumeration is what to investigate; the worker log names each withheld page (issue #187)
- verify coverage by comparing `search_docs` rows (`type = 'wiki_doc'`) against the page list at `https://github.com/{repo}/wiki/_pages`

## 13. Purge pre-migration doc vectors (one-off)

Vector IDs moved from plain text (`{repo}#doc-{path}`) to a hashed scheme in April 2026. Every delete path computes the *current* ID, so doc vectors written before that migration can never be named again: they stay in Vectorize, answer dense queries with their pre-migration content, and take a candidate slot away from the live row for the same file. Deleting the file does not help — the reap removes the current-generation row and leaves the legacy one (issue #204).

Run this once per repository indexed before the migration. It deletes only IDs it rebuilds in the legacy format, and re-embeds nothing.

Admin endpoint:

```text
POST /admin/purge-legacy-vectors?repo=owner/repo
```

Parameters:

- `repo` — `owner/repo`
- `dry_run` — `true` reports the counts and calls Vectorize not at all
- `surface` — `doc` (default), the only value accepted. The migration changed every surface's ID, but doc is the only surface where orphans have actually been measured
- `limit` — IDs per call, `1..2000` (default `500`)
- `cursor` — offset to resume from; pass back the `nextCursor` of the previous response

Body (optional):

```json
{ "paths": [".claude/CLAUDE.md", ".claude/rules/model/absolute.md"] }
```

Paths already deleted from the repository. Their legacy IDs cannot be enumerated from anything the worker still holds, so they have to be named explicitly. Candidates from `paths` are covered before the tree, so a capped run reaches them first.

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Response:

```json
{ "repo": "owner/repo", "surface": "doc", "dryRun": false, "candidates": 512,
  "skippedOversize": 3, "treeTruncated": false, "cursor": 0, "limit": 500,
  "targeted": 500, "deleted": 500, "remaining": 12, "nextCursor": 500, "done": false }
```

Operational notes:

- call it repeatedly, feeding `nextCursor` back in, until `done` is `true`. `remaining` is the count the per-run cap left behind. Send the same `paths` body on every call of a walk: the cursor indexes an ordered list that starts with them, so dropping them shifts every later position
- safe to repeat: deleting an absent ID is a no-op, so a re-run of a finished purge reports the same `candidates` and changes nothing. If a call fails mid-walk, resume from the same `cursor`
- `skippedOversize` counts legacy IDs longer than Vectorize's 64-byte ID cap. Those were rejected at upsert time — that overflow is what forced the migration — so no vector is keyed to them and they are not sent
- `treeTruncated: true` means the Git Trees API cut its listing short, so the tree half of the candidate set is partial. The explicit `paths` half is unaffected
- current-generation vectors are never at risk: the two ID formats are disjoint (`{repo}#doc-…` vs `d:…`) and only rebuilt legacy IDs are passed to the delete call
- the residue is closed, not growing — the legacy scheme stopped writing at the migration — so this endpoint is a one-off per repository, not a recurring job
- verify by searching for a file that was double-indexed: the pre-migration copy (old content, dense-only) should stop appearing

## 14. Close indexed rows that stayed `open` after the item was closed

A row indexed while its issue or PR was open carries `state: "open"`. The state change is mirrored onto the index by the metadata-only path, and that path used to advance its own diff baseline before the mirror writes it guards — so a mirror write that failed was never retried, and the row kept answering searches as a live item (issue #209). The ordering is fixed at the source; this endpoint repairs the rows the old ordering left behind.

Nothing is re-embedded: the true state comes from one `state=open` listing per repo, the sparse side is an `UPDATE`, and the dense side re-upserts the existing vector values with only `state` replaced. `/admin/reset-hashes` is the wrong tool here — it triggers a full re-embedding of the repository.

Admin endpoint:

```text
POST /admin/backfill-issue-state?repo=owner/repo
```

Parameters:

- `repo` — `owner/repo`
- `dry_run` — `true` reports the counts and writes to neither D1 nor Vectorize
- `limit` — rows examined per call, `1..1000` (default `200`)
- `cursor` — issue number to resume after; pass back the `nextCursor` of the previous response

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Response:

```json
{ "repo": "owner/repo", "dryRun": false, "openOnGitHub": 33, "cursor": 0, "limit": 200,
  "scanned": 165, "stale": 132, "ftsUpdated": 132, "vectorsUpdated": 130,
  "vectorsMissing": 2, "nextCursor": null, "done": true }
```

Operational notes:

- call it repeatedly, feeding `nextCursor` back in, until `done` is `true`
- safe to repeat: a row GitHub still lists as open is skipped without a write, so a re-run of a finished repair reports `stale: 0`
- the direction is one-way (`open` → `closed`). That is the direction the defect produced and the one that harms retrieval — a closed decision resurfacing as a live one. It also keeps the scan proportional to the open set rather than to the whole index
- the run aborts with an error rather than closing anything if the open-item listing would exceed 50 pages. Absence from that listing is what marks a row closed, so a partial listing must never be used
- `vectorsMissing` counts stale rows with no vector to refresh. Those are the missing-index-entry surface (issue #210) and are out of scope here; their sparse half still exists and is still repaired
- if the dense write fails, the whole call fails before D1 is touched, leaving the window unrepaired rather than half-repaired. Retry with the same `cursor`
- verify with a `state: "closed"` search for an item you know was closed, or by counting `search_docs` rows: `SELECT COUNT(*) FROM search_docs WHERE repo = ? AND type IN ('issue','pull_request') AND state = 'open'` should match the repository's real open count

## 15. Index the issues and pull requests that never reached the index

The poller embeds at most 50 items per run but fetches up to 200, and it used to move its watermark past the whole batch regardless. Everything the embedding budget deferred was therefore marked for a retry that no later `since` window would fetch, and roughly 55% of the issue and pull request history of the indexed repositories never reached the index (issue #210). The watermark is fixed at the source, but that only stops the leak: a stranded item is re-fetched only when its `updated_at` moves, and closed history never moves again. This endpoint walks the gap directly.

Run it **after** deploying the watermark fix. In the other order, items indexed by the backfill are joined by new ones falling into the same hole.

Admin endpoint:

```text
POST /admin/backfill-issue-index?repo=owner/repo
```

Parameters:

- `repo` — `owner/repo`
- `dry_run` — `true` measures the gap over the scan range and fetches nothing from GitHub
- `limit` — candidate numbers attempted per call, `1..20` (default `15`). Ignored on a dry run
- `cursor` — issue number to resume after; pass back the `nextCursor` of the previous response

Authentication:

- send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header (section 5)

Response:

```json
{ "repo": "owner/repo", "dryRun": false, "cursor": 0, "limit": 15, "maxNumber": 1690,
  "scannedTo": 603, "candidates": 15, "attempted": 15, "indexed": 14, "absent": 1,
  "failed": 0, "nextCursor": 603, "done": false }
```

Operational notes:

- start with `dry_run=true` to size the job. It spends no embedding budget and reports `candidates` over the range it scanned (up to 5000 numbers per call)
- call it repeatedly, feeding `nextCursor` back in, until `done` is `true`. At the default `limit` a repository missing 900 items takes 60 calls
- this endpoint **embeds**, unlike the two repairs above, and each candidate spends 2 of the invocation's 50 external requests on Workers Free — the GitHub fetch and the Workers AI embed (issue #216, issue #311). The defaults are calibrated to it — `15` is the largest value production completed with `failed: 0`, `25` lost its last candidate on every call, and `50` failed the whole call with `Too many subrequests by single Worker invocation`. Anything above `20` is refused
- the `limit` does not have to be exact. The cursor is **held one below the first candidate the call failed to ingest**, so the next call reopens on that number instead of skipping it — an over-generous `limit` costs a wasted call, not a missing item
- safe to repeat: a number that already carries a `search_docs` row is never fetched, so a re-run of a finished sweep reports `candidates: 0`. A call that fails mid-sweep is resumed from the same `cursor`
- `absent` counts numbers GitHub answers 404 for — deleted issues, and numbers whose item was transferred out. They stay candidates on every future sweep, which is why a finished repository still reports a small non-zero `candidates`. They do not hold the cursor: nothing will ever ingest them, so holding there would stall the sweep rather than bound a retry
- `failed` counts candidates whose embed did not land. The next call retries them first, because the cursor was held below the earliest one
- a candidate that fails on *every* attempt therefore stops the sweep, and says so: `nextCursor` comes back equal to the `cursor` you passed in, with `failed` at 1 or more. Step over it by hand with `cursor = nextCursor + 1` — the blocking number is `nextCursor + 1`, and the run log names it as `held before #N`
- the ingest is forced past the body-hash check, so an item whose vector exists but whose FTS5 row is missing is repaired too. This is why the endpoint is not equivalent to waiting for the next poll
- verify by counting distinct numbers: `SELECT COUNT(DISTINCT number) FROM search_docs WHERE repo = ? AND type IN ('issue','pull_request')` should approach the repository's real issue + PR count

## Versioning and published artifacts

The published bridge version is the version **committed** in `mcp-server/`, raised in a PR before the release. The release tag (`v` followed by canonical SemVer, for example `v0.13.0`, without `+` build metadata) must equal it. Nothing writes a version at publish. Requirement: [release-packaging](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.md).

To raise the version, run from the repository root in the release PR:

```sh
node scripts/sync-release-version.mjs v0.13.0
```

The script validates the entire tag and all four metadata files before writing. It synchronizes only these fields, then re-reads the files and asserts that every field equals the tag without its `v` prefix:

| Location | Fields rewritten |
|---|---|
| `mcp-server/package.json` | `version`, also used by runtime MCP serverInfo and remote clientInfo |
| `mcp-server/package-lock.json` | `version` and `packages[""].version` |
| `mcp-server/manifest.json` | `version` |
| `mcp-server/server.json` | `version` and every `registryType: "npm"` package entry's `version` |

Dependency versions, schema identifiers, Node requirements and non-npm registry entries are preserved. The private root package's Worker version is outside this contract. Add `--check` to verify without writing; the CI `package` job runs `--check` with the version in `mcp-server/package.json` before packing, so the four files must agree on every commit.

### Packages built by CI

On every push to main and pull request to main, the CI `package` job builds the npm tarball (`github-rag-mcp-<version>.tgz`) and the MCP Bundle (`github-rag-mcp.mcpb`) and keeps them as the artifact `github-rag-mcp-packages-<commit SHA>` (30 days for push-to-main runs, 7 days for pull request runs). The acceptance check runs on these files from the candidate commit's push-to-main run, and the release publishes the same files; nothing is rebuilt at publish.

### Publishing a release

`.github/workflows/cd.yml` is started by hand (workflow_dispatch) with the tag, the acceptance result comment and an optional summary. It reads the candidate commit and both SHA-256 values from the comment (format: [release-packaging R-6](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.md)), matches the CI artifact against them, and only then drafts the release at that commit, attaches both files, publishes the verified tarball to npm and publishes the release. Any mismatch publishes nothing and deletes the draft. If npm already holds the version with the same bytes (a re-run after the npm step succeeded), the npm publish is skipped; with other bytes, the run fails.

<a id="npm-publishing-authentication"></a>
### npm publishing authentication

`.github/workflows/cd.yml` publishes `github-rag-mcp` to `https://registry.npmjs.org` using [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/). Its single `release` job has `contents: write`, `actions: read`, `issues: read` and `id-token: write`. It runs on GitHub-hosted `ubuntu-latest` with Node 24 and installs npm **11.19.1** in the ephemeral runner (the OIDC minimum is npm 11.5.1 / Node 22.14.0). It passes no `NODE_AUTH_TOKEN` or `NPM_TOKEN` to publishing. For the dist-tag and which tags are refused, see [release-packaging R-4](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.md).

The npm package's trusted publisher must match GitHub Actions / organization `Liplus-Project` / repository `github-rag-mcp` / workflow filename `cd.yml`, with no environment name and direct `npm publish` allowed. Keep the publishing workflow named `cd.yml`. The package repository URL is `git+https://github.com/Liplus-Project/github-rag-mcp.git`. The owner reported registering this publisher on 2026-10-30 JST; registry-side agreement remains unverified until an authorized real publish succeeds.

Workflow validation, package dry-runs and normal CI do not verify OIDC authentication or publish a package. Issue #256 remains open until a separately authorized release verifies OIDC publication and the distributed artifacts. Only after that success, and after confirming no other use, may removal of the old repository secret be considered; this implementation does not retrieve, replace or delete it.

## Troubleshooting

### `GITHUB_TOKEN not configured`

Neither worker secret that can read GitHub (`GITHUB_APP_PRIVATE_KEY`, `GITHUB_TOKEN`) is set.

### `GitHub App installation token unavailable`

`GITHUB_APP_PRIVATE_KEY` is registered, but no token could be obtained. The rest of the line is the reason: an unreadable key, a missing `GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID`, or GitHub's answer (401: the key does not belong to the App, or was deleted; 404: wrong installation ID; 403: the installation is suspended).

### `POLL_REPOS not configured`

The plain-text variable is missing.

### GitHub API 401 or 403

The token in use is expired, or lacks a permission or a repository. With `GITHUB_APP_PRIVATE_KEY` registered, check the App installation; otherwise check `GITHUB_TOKEN`.

### Sign-in or refresh refused for organization membership

The client receives `access_denied` (sign-in) or `invalid_grant` (refresh) for a user who is not an active member of `LOGIN_ORG`; a pending invitation counts as not a member. `temporarily_unavailable` (sign-in) or `503 server_error` (refresh) means membership could not be confirmed, and `npx wrangler tail` shows the cause: `Organization membership check answered 403` usually means the App lacks Members: read, or its installation has not approved it.

### OAuth callback fails

The GitHub App callback URL does not exactly match the worker callback URL.

### Webhook verification fails

`GITHUB_WEBHOOK_SECRET` does not match the value configured in the GitHub App.


## Full sparse doc/wiki preparation

This prepares text beyond the ingest ceiling (8000 characters) so that `doc_context: matched` searches can find it. Default ingestion and search work without it, and preparing changes neither embeddings nor default search responses. What must be satisfied is in [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md).

### Before you start

1. Note the way back: keep the bookmark from `wrangler d1 time-travel info github-rag-fts`, and the repository, type and counts you are about to touch. Take them again both before the migration and before `apply=true`.
2. Apply migration 0009. Both the preparation endpoints and enabling need it. Existing prefix bodies, FTS5 tables and vectors do not change.

   ```bash
   wrangler d1 migrations apply github-rag-fts --remote
   ```

3. Keep `DOC_SPARSE_CONTEXT_ENABLED = "false"` while preparing. Prepared sources can be searched with `matched` even while it is `false`.

Send the Worker's `ADMIN_TOKEN` value in the `ADMIN_TOKEN` header to both endpoints (section 5). Doc originals are fetched with the Worker's GitHub read token (section 5). Keep secret values out of configuration files, the repository and chat.

### Prepare

```text
POST /admin/backfill-doc-sparse?repo=owner/repo&type=doc
```

- `type` — `doc` or `wiki_doc`; run them separately
- `apply` — writes only when `true`. Omitted, the call is a plan: it fetches and checks originals but stores nothing
- `limit` — sources per call, `1..10` (default `5`)
- `max_bytes` — total bytes of originals per call; default and maximum 1 MiB
- `cursor` — where to resume (default `0`); pass the previous response's `next_cursor`
- `force` — `true` judges sources again even when already prepared at the same version

1. Read the plan and check the targets, conflicts and errors.
2. Confirm the bookmark and what a restore would affect, then add `apply=true` to the same parameters.
3. Look at the result before moving to the next `cursor`. Do not run every repository at once. A `next_cursor` of `null` means the end.

Applying to the same source again adds no full text, index entry or vector.

The response carries the target `repo` and `type`, `observed_at`, `source_bytes` (total of the originals read completely), `budget_exhausted` (also `true` when the cap was hit by an original that was not obtained), `counts`, per-source `results` (version, status, reason, sizes) and `next_cursor`.

| `status` | Meaning | What to do, and `next_cursor` |
|---|---|---|
| `success` | Full text prepared (in a plan: it can be) | Moves on. `prefix_version_repair: true` marks that an old version left on the index row is corrected too |
| `unchanged` | Already prepared at the same version | Moves on |
| `out_of_range` | Over a limit, or not valid UTF-8 (`invalid_utf8`); treated as prefix-only | Moves on. Judged again at the next version or with `force=true` |
| `missing` | The record or the GitHub original does not exist | Moves on. After fixing it, call again with an earlier `cursor` |
| `conflict` | The version or prefix does not match, or cannot be verified | Same. `source_byte_limit_unverified` means the original did not fit even the initial budget and the call stopped fetching |
| `retryable_error` | Fetching or writing failed. `byte_budget_deferred` only means the remaining budget was too small | Stays before that source. Call again with the same `cursor` |

Count the state of preparation with:

```text
POST /admin/doc-sparse-stats?repo=owner/repo&type=doc
```

`rows` gives counts and total sizes per state (`full` / `out_of_range` / `unprepared` / `version_mismatch`) and index version. `legacy_version_unverified` counts sources that have a prepared row (`out_of_range` included) but no version on the index row. It counts indexed sources, not the files now in the repository.

### Keep full text at ingest too

After 0009 is applied, set `DOC_SPARSE_CONTEXT_ENABLED = "true"` and deploy; doc and Wiki ingestion then writes full text as well. A source updated while it is `false` loses its full text and goes back to prefix-only.

### Going back

The usual way back is to set `DOC_SPARSE_CONTEXT_ENABLED` to `"false"`, which stops full-text writes. Default search and prefix ingestion continue.

Restoring the whole D1 database is a separate decision.

- It takes back not only full text but every other index and the relation edges in the same D1 database, and cancels queries and transactions in flight ([D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)). Confirm the noted bookmark and the affected scope first.
- Stop D1 writes from the webhook, cron and admin endpoints while it runs.
- Durable Objects and Vectorize do not go back with it. After a restore, check separately that the structured store's versions, the vectors and the prefix rows agree.
- D1 export cannot handle virtual tables, so it is not a backup of this database ([D1 import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)). Do not rely on importing into the populated D1 database as the only guarantee of recovery. Importing into an empty D1 database and switching the binding is an option only with a complete backup and a verified procedure.
- A restore for this procedure has not been run or verified yet ([background](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.md) "Document full text").
