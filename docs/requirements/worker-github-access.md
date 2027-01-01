# Worker GitHub access

## Purpose

Run the Worker's own GitHub reads (cron, push webhook, admin endpoints, the doc bodies of `search`) on a token owned by the organization, not by a person, so indexing does not stop when a personal account becomes unusable.

## Requirements

- **R-1 Installation token** — When `GITHUB_APP_PRIVATE_KEY` is registered, the Worker signs a JWT (RS256) for the organization-owned GitHub App and exchanges it at `POST /app/installations/{GITHUB_APP_INSTALLATION_ID}/access_tokens` for an installation token, which it reads with. The JWT lifetime stays inside GitHub's 10-minute limit and allows for clock skew. PKCS#1 and PKCS#8 PEM keys are both used as-is.
- **R-2 Without a key** — With no key registered, reads use `GITHUB_TOKEN` and no token request is made.
- **R-3 When no token can be obtained** — With a key registered but no token obtainable (an empty or unreadable key, or a missing ID, included), the error is logged and the read fails. There is no fallback to `GITHUB_TOKEN`. Cron ends without advancing any repository; push webhooks and admin calls fail per read, and `search` succeeds with the docs marked as unread ([Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md) R-7). With no read credential at all, cron also ends without doing anything.
- **R-4 Reuse** — The token lives only in isolate memory and is reused until five minutes before it expires. A changed key or App is not served the old token. After a failure, the next read asks again. It is never written to KV, D1, the Durable Object, logs or responses.
- **R-5 Budget accounting** — Token requests count as outbound requests in the run budget ([Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-2). At most one successful request per invocation. A token served from cache is not counted.
- **R-6 Which paths use it** — MCP tool reads of GitHub (the doc bodies of `include_content`) use this token too, not the signed-in user's OAuth token. The Wiki cron does not read the GitHub API and asks for no token. Admin endpoints are authenticated with `ADMIN_TOKEN`, which is not used to read GitHub ([Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) R-1).

## Scope

- Deployments with a GitHub App created in the organization and installed on the target repositories. `GITHUB_APP_ID` and `GITHUB_APP_INSTALLATION_ID` go in `[vars]`, `GITHUB_APP_PRIVATE_KEY` in a Worker secret.
- GitHub returns `Vary: Authorization` on these lists, so a token change can make a saved ETag stop matching and turn a 304 into a full response. The budget already counts full responses, so ingestion correctness is unchanged.

## Pass conditions

- **R-1** — With the key registered, each path reads with an installation token from one token request. The JWT stays within the 10-minute limit.
- **R-2** — Without a key, each path reads with `GITHUB_TOKEN` and no token request is made.
- **R-3** — When no token can be obtained, each path reads nothing. With neither `GITHUB_TOKEN` nor a key, cron stops. Cron runs on the App alone.
- **R-4** — The same token is used until five minutes before expiry, and a changed key or App asks again. After a failure a request is made again. On every path, the token, the JWT and the key appear in nothing handed to KV, D1, Vectorize, the Durable Object or the model, nor in logs or return values, and the same holds when the GitHub read fails.
- **R-5** — Token requests are counted even when every read renews the token. A cached token is not counted.
- **R-6** — `search` reads docs with this token. The Wiki cron runs without a usable App and makes no token request. `GITHUB_TOKEN` is used only for keyless reads.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`). In test names, `%s` expands to `light cron` / `comments cron` / `diffs cron` / `push webhook` / `purge-legacy` / `backfill-issue-state` / `backfill-issue-index`.

- **R-1** — `src/github-app-auth.test.ts` "stays inside GitHub's 10-minute limit and tolerates clock skew", "exchanges an App JWT for the installation's token", "%s reads with the installation token from one token request".
- **R-2** — `src/github-app-auth.test.ts` "returns GITHUB_TOKEN and makes no request", "%s keeps reading with GITHUB_TOKEN while no key is registered".
- **R-3** — `src/github-app-auth.test.ts` "%s reads nothing when the token cannot be obtained", "cron runs on the App alone, and stops when no credential is configured".
- **R-4** — `src/github-app-auth.test.ts` "reuses the token until five minutes before it expires", "does not reuse a token across a changed key or App", "asks again after a failure", "%s puts the installation token in no store, log or answer".
- **R-5** — `src/run-budget.test.ts` "counts the App token request, and not a cached token", "counts token requests, even when every read renews the token".
- **R-6** — `src/hybrid-search.workers.test.ts` "reads docs with the Worker's read token and wiki pages with none", "marks docs, and still reads wiki pages, when no token can be obtained" (also R-3). `src/github-app-auth.test.ts` "wiki cron makes no token request and runs without a usable App", "leave env.GITHUB_TOKEN to the fallback mode".

## Implementation

- [src/github-app-auth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/github-app-auth.ts) — JWT signing, token acquisition and reuse
- [src/run-budget.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/run-budget.ts) — counting token requests
- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — cron reads
- [src/webhook.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/webhook.ts) — push webhook reads
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — doc body reads of `search`
