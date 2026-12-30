# Worker OAuth authorization (CIMD and consent page)

## Purpose

Let MCP clients sign in to the Worker with GitHub App + OAuth 2.1, accept URL-form `client_id`s (Client ID Metadata Documents, CIMD), and have the user confirm on a page which redirect target receives the authorization before going on to GitHub.

## Requirements

- **R-1 Client registration modes** — The Worker keeps Dynamic Client Registration (`registration_endpoint`, `/oauth/register`) while accepting URL-form `client_id`s as CIMD and advertising `client_id_metadata_document_supported: true`. Registered clients' resolution, grants and refresh work as before, without any document fetch.
- **R-2 The bridge's document** — The Worker serves the bridge's document at `GET /oauth/client-metadata.json`. Its `client_id` is `<issuer origin>/oauth/client-metadata.json` and its `redirect_uris` is `["http://127.0.0.1/callback"]` (no port). The document fits in 5 KiB and carries the fields MCP requires. A sign-in by another user or on another machine using the same document does not revoke existing grants.
- **R-3 Fetchable URLs** — A `client_id` URL is not fetched unless it is https, has a non-root path, contains no userinfo, fragment, dot segment (`%2e` included), whitespace, control character or backslash, is at most 2048 characters, uses the default port, and has a DNS-name host (not an IP literal, single label or special-use name). The callback applies the same check before fetching the document again.
- **R-4 Usable documents** — A document must carry `client_name`, have `token_endpoint_auth_method` `none`, and declare `authorization_code` and `code`. URLs inside the document are not fetched. A fetch is abandoned after 10 seconds to response headers or 15 seconds for the whole fetch including the body.
- **R-5 Uniform refusal** — Any document-related failure answers `400 invalid_client` at authorize and callback and `401 invalid_client` at token, with the same description regardless of the reason.
- **R-6 Fetch rate limit** — Authorize, callback and token calls together are limited to 10 per minute per `CF-Connecting-IP`; beyond that, nothing is fetched and `429` with `Retry-After: 60` is returned. The Worker's own document, registered `client_id`s and URLs refused for their shape are not counted. Failures are not remembered, so a corrected document works on the next try.
- **R-7 Consent page** — `GET /oauth/authorize` does not send a valid request to GitHub but answers `302` to `/oauth/consent`. A missing client, or a registered client's unknown or missing redirect URI, answers `400 invalid_request`. The consent page shows the client name (stated as the client's own, unverified claim), the `client_id` host for URL-form clients, and the redirect URI's host with the full URI. A loopback redirect (host `localhost`, `*.localhost`, `127.0.0.0/8` or `[::1]`) gets a warning that authorization goes to a program on this computer, a web redirect a warning naming the host, and a non-http(s) scheme is shown as such. Every displayed value is escaped. Only `decision=approve` proceeds to GitHub; anything else returns to the client's redirect URI with `error=access_denied` and the client's `state`, without a code. Methods other than GET and POST are refused.
- **R-8 Binding to the browser** — The consent token and the `state` sent to GitHub are signed with a key derived from `GITHUB_CLIENT_SECRET` and carry their kind (consent / GitHub), a hash of the browser cookie (`__Host-github-rag-mcp-oauth`, `Secure; HttpOnly; SameSite=Lax; Path=/`), a 10-minute expiry from each step, and the parsed request. `GET /oauth/callback` accepts only a GitHub `state` signed for the same browser and otherwise answers `400 Invalid state parameter` before using GitHub's code. Nothing is written server-side until completion. Parallel flows in one browser can all complete.
- **R-9 Page protection** — The consent page is served with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. The authorize and consent redirects carry the last two as well.
- **R-10 Outbound traffic** — The `global_fetch_strictly_public` compatibility flag that CIMD requires is enabled. The Worker's outbound hosts are limited to GitHub's (`api.github.com`, `github.com`, `raw.githubusercontent.com`) and the Worker's own zone.

## Scope

- Every MCP client using the Worker's `/oauth/*`. The main user is the bundled bridge ([Bridge authentication](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.md)).
- Who may sign in is narrowed further by [Organization-only sign-in](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.md).
- The rate limit is per isolate and not consistent across the Workers fleet; a global limit needs a Cloudflare Rate Limiting rule.
- The library's fetch follows redirects, treats any 2xx as success, does not reject DNS names resolving to special-use addresses, and may cache errors and invalid documents. Loopback redirect URIs match on any port. These are accepted residual differences.
- If the user approves on a page showing an attacker's host, the code goes there; this page is the defence. Approval is asked on every authorization.

## Pass conditions

- **R-1** — Metadata carries both the CIMD advertisement and the DCR endpoint. Registered clients are issued and refreshed without a document fetch, re-authorization of the same client revokes the earlier grant, and grants issued before the document path existed still refresh.
- **R-2** — The bridge document is public, cacheable and names itself, and authorize, callback, token and refresh complete on an ephemeral port. Another port passes; a host the document does not declare does not. A sign-in on one machine does not sign another out.
- **R-3** — Each violating URL (http, no path, userinfo, fragment, dot segment, IP literal, whitespace and the like) is refused without a fetch.
- **R-4** — A valid third-party document completes the flow. A non-loopback redirect URI needs an exact match. A document whose body never finishes is abandoned on both endpoints. URLs named by the document are not fetched.
- **R-5** — A token request whose document cannot be resolved gets the same refusal as authorize. A callback whose document can no longer be resolved is refused uniformly.
- **R-6** — The 11th authorize gets `429` and `Retry-After` without a fetch. The three endpoints share one count, and other callers are unaffected. The three uncounted kinds are not counted.
- **R-7** — Authorize goes to the consent page, not GitHub, and an attacker's registered redirect stops at a page naming the attacker's host. Cancel returns `access_denied` without a code. A client name crafted to inject markup is escaped. A registered client's unknown or missing redirect URI gets 400.
- **R-8** — A `state` whose request was altered, a `state` signed for another browser, the consent token used in place of the `state`, anything past ten minutes, the page and decision in a browser without the cookie, and an altered consent token are all refused. Two flows in one browser both complete.
- **R-9** — The consent page, and the page shown when a request cannot continue (expired and the like), carry the four headers with the required values. The redirects of authorize, approve and cancel carry `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- **R-10** — `wrangler.toml` carries the flag, and an outbound host other than GitHub's appearing in `src/` fails CI.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/oauth-cimd.workers.test.ts` "advertises CIMD alongside the unchanged DCR endpoint", "issues and refreshes through KV alone, without any document fetch", "still revokes this user's earlier grant for the same client on re-authorization", "keeps refreshing a grant issued before the document path existed", "keeps the library's answer for an unknown registered client_id".
- **R-2** — `src/oauth-cimd.workers.test.ts` "is served publicly, is cacheable, and names itself", "completes authorize, callback, token exchange and refresh on an ephemeral port", "accepts another ephemeral port but no host the document does not declare", "keeps a login on one machine from signing out another". `src/client-metadata.test.ts` "is its own client_id and carries the fields MCP requires", "declares only the loopback address the bridge listens on, with no port", "stays within the library's 5 KiB document limit".
- **R-3** — `src/client-metadata.test.ts` the isFetchableClientIdUrl group ("accepts %s", "rejects %s"), "does not take a registered client_id for a document URL".
- **R-4** — `src/oauth-cimd.workers.test.ts` "completes the flow when the document is valid", "requires an exact match on a non-loopback redirect URI", "gives up on a document whose body never finishes, on both endpoints", "fetches no URL the document names". `src/client-metadata.test.ts` "accepts a public authorization_code client" and the rest of the isUsableMetadataClient group, and the withClientMetadataDeadline group.
- **R-5** — `src/oauth-cimd.workers.test.ts` "gives a token request the same refusal when the document cannot be resolved", "answers uniformly when the document can no longer be resolved at the callback".
- **R-6** — `src/oauth-cimd.workers.test.ts` the "the limit on fetches a caller can cause" group ("refuses the 11th authorize with 429 and Retry-After, without fetching" and six more). `src/rate-limit.test.ts`, every test.
- **R-7** — `src/oauth-cimd.workers.test.ts` "sends authorize to the consent page with a host-only browser cookie, not to GitHub", "stops an attacker's registered redirect at a page naming the attacker's host", "names the client_id host of a document client, and warns on a loopback redirect", "escapes a client name chosen to inject markup", "sends a cancel back to the client as access_denied, with no code", "answers a registered client's unknown or missing redirect URI with 400", "allows only GET and POST". `src/consent.test.ts` the describeRedirect and escapeHtml groups.
- **R-8** — `src/oauth-cimd.workers.test.ts` "refuses a signed state whose request was altered", "refuses a state signed for another browser", "refuses the consent page's token in place of the GitHub state", "refuses a state and a consent token past their ten minutes", "refuses the page and the decision in a browser without the cookie", "refuses an altered consent token", "lets two flows in one browser both complete". `src/consent.test.ts` the signed tokens and readBrowserCookie groups.
- **R-9** — `src/oauth-cimd.workers.test.ts` "serves its pages unframeable, uncached, scriptless and without a referrer", "keeps the redirects of authorize and of both decisions uncached and without a referrer".
- **R-10** — `src/client-metadata.test.ts` "is set in wrangler.toml, without which the library refuses every URL client_id", "leaves the Worker's outbound calls on GitHub hosts only".

## Implementation

- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — OAuth provider configuration and `/oauth/*` routing
- [src/oauth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/oauth.ts) — authorize, callback and token handling
- [src/client-metadata.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/client-metadata.ts) — CIMD URL and document checks, the bridge document, fetch deadline
- [src/consent.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/consent.ts) — consent page, signed tokens, cookie
- [src/rate-limit.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/rate-limit.ts) — fetch rate limit
- [wrangler.toml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/wrangler.toml) — compatibility flag CIMD requires
