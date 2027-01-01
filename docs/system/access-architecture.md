# Access architecture

How a client reaches the Worker, and where sign-in and tokens are handled. What must be satisfied is owned by [MCP surface](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.md), [Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md), [Organization-only sign-in](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.md), [Bridge authentication](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.md) and [Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md); the reasons are in [Access decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/access-decisions.md).

## Path

```text
MCP client -- stdio (2025 era, SDK v1) -- bridge -- HTTPS POST /mcp (2026-07-28) -- Worker
                                            |
                                            +- browser: /oauth/authorize -> /oauth/consent
                                                        -> GitHub -> /oauth/callback -> 127.0.0.1
```

- Revision `2026-07-28` is a contract between this repository's two artifacts only, the Worker and the bridge. `mcp-server/server.json` declares stdio as its only transport, and the bridge is the only way to the Worker.
- The Worker is one deployment for everyone; bridges are per user. The Worker's revision changes at once, and a bridge catches up when its host process restarts.
- The Worker's Zod schemas own the tool contract. `scripts/generate-tool-contracts.mjs` produces the JSON bundled with the bridge, and `scripts/check-schema-drift.mjs` checks in CI that nested schemas, bounds, defaults and annotations match for all four tools.

## Tokens and secrets

| What | Used for | Kept in | Lifetime |
|---|---|---|---|
| Worker access token | Bridge → Worker | The bridge's token file, the Worker's KV | 1 hour |
| Worker refresh token | Same | Same | 30 days |
| User's GitHub token | Learning who signed in, at sign-in only; not used afterwards | The grant's props (KV) | GitHub's rules |
| App installation token | GitHub reads of cron, the push webhook, repairs and MCP tools (docs of `include_content`); the organization check | Isolate memory only | 1 hour from GitHub, used until 5 minutes before expiry |
| App JWT | Getting the installation token | Not stored | 9 minutes, with the issue time set 60 seconds back |
| `GITHUB_TOKEN` | Reads when there is no key | Worker secret | — |
| `ADMIN_TOKEN` | Authentication of admin endpoints; opens nothing else | Worker secret, the caller's environment variable | Until replaced |
| `GITHUB_WEBHOOK_SECRET` | Webhook signatures | Worker secret | — |
| `GITHUB_CLIENT_SECRET` | Exchanging GitHub's code; the key of the consent tokens | Worker secret | — |

## Consent tokens

| Item | Value |
|---|---|
| Form | `v1.<base64url JSON payload>.<base64url HMAC-SHA256 over "v1.<payload>">` |
| Key | HKDF-SHA256 from `GITHUB_CLIENT_SECRET`, info `github-rag-mcp oauth state v1` |
| Payload | Kind (`consent` or `github`), SHA-256 of the browser cookie, expiry (10 minutes from each step), the parsed authorization request, and for `consent` the client name to display |
| Cookie | `__Host-github-rag-mcp-oauth`, 32 random bytes, `Secure; HttpOnly; SameSite=Lax; Path=/`, `Max-Age=3600`. Set again at each step, reusing an existing value |
| Server-side state | None. Nothing is written until sign-in completes and the grant is created |

Rotating `GITHUB_CLIENT_SECRET` invalidates only flows in progress. Existing grants, tokens and registered clients are unaffected. Besides the headers of [Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md) R-9, the consent page also sends `X-Content-Type-Options: nosniff`.

For clients that use a document, the callback also passes the CIMD gate, because completing the flow fetches the document again and that fetch counts too.

## Who checks what for URL-form `client_id` (CIMD)

`clientIdMetadataDocumentEnabled` of `@cloudflare/workers-oauth-provider` (0.3.3) is used. Without `global_fetch_strictly_public`, the library neither advertises nor accepts CIMD. The flag applies to every `fetch()` of the Worker, and requests to its own zone go through Cloudflare's front door instead of straight to the origin.

| Check | Owner |
|---|---|
| https with a non-root path, the fetch, the 5 KiB cap (declared length and bytes actually read), `client_id` matching the URL, `redirect_uris` not empty and valid, `token_endpoint_auth_method` being `none` or `private_key_jwt`, 10 seconds to the response headers | Library |
| 15 seconds for the whole fetch including the body | Worker (`withClientMetadataDeadline`): authorize, callback, token |
| 10 calls per minute per `CF-Connecting-IP` | Worker (`clientMetadataGate`, `src/rate-limit.ts`) |
| The URL's shape (userinfo, fragment, dot segments, whitespace, control characters, 2048 characters, port, host) | Worker (`isFetchableClientIdUrl`) |
| `client_name` present, authentication method `none`, `authorization_code` and `code` declared | Worker (`isUsableMetadataClient`): authorize |
| The same failure answer whatever the cause | Worker |
| A later sign-in with the same document does not revoke earlier grants (`revokeExistingGrants: false`) | Worker. Registered clients keep the library's default |

Calls are counted, not fetches. One authorize can fetch twice, and `cf.cacheEverything` hits cannot be told apart.

The Worker itself serves the bridge's document (`GET /oauth/client-metadata.json`) with `Cache-Control: public, max-age=3600`. The library has no hook for local resolution, so the Worker fetches its own URL through the front door: once per resolution on the authorize side and once per token request.

## Bridge

- Its records are `oauth-tokens.json` (tokens) and `oauth-client.json` (the DCR registration) in `~/.github-rag-mcp/`, mode 0600, replaced with completed files.
- The environment variable `RAG_WORKER_URL` changes the target. The default is the organization's shared Worker.
- Choosing the client, reusing tokens and sharing one flow are in [Bridge authentication](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.md). The advance request gives up after 15 seconds and discards the cookie it receives. Cancelling on the consent page arrives as `error=access_denied` and is reported as an authorization failure.
- If the document cannot be fetched during a refresh, `invalid_client` comes back and the bridge goes on to a new browser flow, as with any other refresh failure.
