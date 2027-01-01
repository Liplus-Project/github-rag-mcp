# Access decisions

Why the current shape of the MCP revision, sign-in, GitHub reads and the bridge was chosen, and which alternatives were not taken. What must be satisfied is owned by `docs/requirements/`, and parts and contracts by [Access architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## MCP revision

Requirements: [MCP surface](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.md)

- **No compatibility lane for the 2025 era.** The SDK has a stateless fallback, and it is not enabled. The reason is not that it would be technically wrong, but that an unmaintained fallback becomes dead code. The condition for removing it (nobody arrives on the old lane) can be observed, but nobody goes to look. The breakage is absorbed by a minor release and a README notice.
- **Old bridges pinned to a version are cut off.** The Worker changes at once and a bridge catches up when its host restarts. A user who pinned the version does not recover by restarting. This was accepted knowingly.
- **The bridge does not probe for the revision.** Its only counterpart is this repository's Worker.
- **The bridge's face toward clients stays on the 2025 era.** Moving that side is separate work.
- **`tools/list` is answered from bundled JSON.** Startup needs neither authentication nor network. The check that compared only names and enums was widened to nested schemas, bounds, defaults and annotations, so CI stops any drift.

## GitHub reads

Requirements: [Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md)

- **Read with the token of an organization's App, not a person's.** The index does not stop when a personal account becomes unusable.
- **No fallback to `GITHUB_TOKEN` when the App fails.** Reads would keep succeeding on a personal token and hide that the App is broken.
- **A changed token can make ETags stop matching.** On 2026-11-30 the same list's ETag was seen to differ with and without a token. Two installation tokens were not compared. The budget already counts ordinary responses and retries do not depend on 304, so correctness is unaffected.
- **The doc bodies of `include_content` are read with the Worker's token too** ([#437](https://github.com/Liplus-Project/github-rag-mcp/issues/437)). They used to be read with the user's GitHub token stored at sign-in. Nothing renews that token, so it can expire while the sign-in is still valid. Only active members of the organization can sign in, they can already read the indexed body of the same docs (the first 8000 characters) with `vector_ids`, and only docs in the index are read.
- **The user's GitHub token is not renewed at refresh.** It would add the rotation of GitHub's refresh token and the handling of its failures, and a grant whose token is already dead would stay broken until the next sign-in.

## Admin endpoints

Requirements: [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) R-1

- **A secret of their own, `ADMIN_TOKEN`.** Decided by a human on 2027-01-01. AI sessions call these endpoints, so they hold the value. When it was a GitHub token, a leak opened GitHub too; now it reaches only the management of the index. GitHub reads had already moved to the App's token, so nothing but this authentication still needed `GITHUB_TOKEN` handed out.
- **`ADMIN_TOKEN` is the only exception to adding no dedicated secret.** The decision of 2026-10-13 ([#286](https://github.com/Liplus-Project/github-rag-mcp/issues/286)) still stands as the principle; that issue records no detailed reason for it. A human allowed this one exception ([#429](https://github.com/Liplus-Project/github-rag-mcp/issues/429)). Do not take it as a precedent: ask a human before adding any other dedicated secret.
- **`GITHUB_TOKEN` is not kept as a second way in.** While it works, there is still a reason to hand it out. The cost is that every admin endpoint answers 401 until `ADMIN_TOKEN` is registered.

## URL-form `client_id` (CIMD)

Requirements: [Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md) R-1 to R-6

- **DCR stays.** Registered clients, and clients that do not use a URL as `client_id`, keep working.
- **The Worker serves the bridge's document.** Compared with a repository or GitHub Pages, it needs no outside setup, puts no outside host in the path of sign-in and refresh, changes together with the Worker's version, and also works for a self-hosted Worker.
- **`redirect_uris` has no port.** The bridge listens on a free port of `127.0.0.1`, which a static document cannot list. This relies on RFC 8252's treatment of ports and would fail on an authorization server that applies the exact match of draft §4.2 literally. The only server this document is used with is the Worker that serves it. The `localhost` form is never sent, so it is not declared.
- **A later sign-in with the same document does not revoke grants.** Everyone uses the same URL, so revoking would sign other devices out.
- **The cause of a failure is not returned.** Every cause gets the same answer, so that this endpoint cannot be used as a probe. Not fetching URLs with a non-default port has the same reason.
- **Failures are not remembered.** Draft §5.2 forbids caching errors and invalid documents. Whoever picks the URL can avoid it by changing the path, so it would not restrain anything either.
- **A per-isolate fetch limit is accepted.** Requests spread over many IPs or isolates get through. A global limit needs a Cloudflare Rate Limiting rule.

The library's fetch (0.3.3) still differs from the draft (client-id-metadata-document-02). These cannot be closed without replacing the fetch.

| Difference | What guards it now |
|---|---|
| Follows redirects and treats every 2xx as success (draft §5 forbids following and accepts only 200) | The document is not used unless it names the original URL |
| Does not refuse DNS names that resolve to special-use addresses (draft §8.6) | `global_fetch_strictly_public`, and there being no private network behind the Worker |
| `cf.cacheEverything` can also cache errors and invalid documents | None. A corrected document may take effect only after the cache expires |
| Does not check Content-Type. A `client_secret` in the document is ignored rather than refused. `grant_types` is not enforced at the token endpoint | The Worker checks for `none` and `authorization_code` at authorize |
| A loopback redirect URI matches on any port (RFC 8252 §7.3, applied to `localhost` too) | The bridge's document relies on this |

## Consent page

Requirements: [Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md) R-7 to R-9

- **A page of the Worker sits between the request and GitHub.** Anyone can register a redirect URI or write one in a document, and GitHub returns a user who already authorized the App to the callback without showing anything. Without the page, merely opening an `/oauth/authorize` URL delivered a code to any registered redirect URI. Reproduced in production on 2026-11-29.
- **The client name is labelled as unverified.** The client chooses it. If a user approves a page that shows an attacker's host, the code goes there. The page is the defence, not the name.
- **Earlier approvals are not remembered.** It asks on every authorization.
- **The key is derived from `GITHUB_CLIENT_SECRET`.** No new secret is needed.
- **Tokens carry their kind.** A consent token cannot stand in for the `state` given to GitHub.
- **The cookie is `Lax`.** GitHub returns to the callback with a GET from another site, where a `Strict` cookie would not be sent. A form submitted from another site does not carry a `Lax` cookie, so it fails the binding.
- **The cookie value is reused.** Parallel flows in one browser do not break one another.
- **No `form-action`.** Browsers apply it to redirects after the submission too, and those go to GitHub or the client's redirect URI.
- **Authorize keeps returning `302`.** The bridge's advance request reads `302` as acceptance, and bridges already published keep working.

## Members of the organization only

Requirements: [Organization-only sign-in](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.md)

- **Decided by membership, not by a list of names.** Decided by a human on 2026-12-02. Before that, anyone able to authorize the non-public App could sign in. Grants already issued are covered from their next refresh.
- **Asked with the Worker's token.** At refresh time the user's stored GitHub token may have expired. The Worker's token is fresh and can read private membership.
- **A refusal does not rotate the refresh token.** Someone who becomes a member again continues with the same token.

## Bridge

Requirements: [Bridge authentication](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.md)

- **Try once before opening the browser.** In a browser flow, a refused document cannot be observed.
- **The token keeps the `client_id` that issued it.** When another process replaces the shared registration, the refresh would no longer match.
- **Files are replaced only after being fully written.** Several processes read the same files.
