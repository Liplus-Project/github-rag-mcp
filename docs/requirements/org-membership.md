# Organization-only sign-in

## Purpose

Allow only active members of one GitHub organization to sign in to the Worker and read the index, and cut off a user who stops being a member at their next refresh.

## Requirements

- **R-1 Organization** — The organization is `LOGIN_ORG` in `[vars]`, or `Liplus-Project` when unset or empty. The decision is membership itself; no list of account names is kept.
- **R-2 Query** — Ask `GET /orgs/{org}/memberships/{login}` with the Worker's GitHub read token ([Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md)), not the user's token. Only `state: "active"` with a numeric user ID equal to the signed-in user counts as a member.
- **R-3 At sign-in** — Ask at `/oauth/callback`, after reading the GitHub user and before creating the grant. A refusal returns to the client's redirect URI without a code: `error=access_denied` for non-members and pending invitations, `error=temporarily_unavailable` when membership cannot be confirmed, both with the client's `state`. The GitHub token obtained is not stored.
- **R-4 At refresh** — Ask on every `refresh_token` grant, before changing the grant. A non-member gets `400 invalid_grant`, an unconfirmed check `503 server_error`. Neither rotates the refresh token, so a user who becomes a member again can refresh with the same token. Grants issued before this check are judged from their next refresh. A registered client's refresh is judged the same way.
- **R-5 Refuse when unsure** — `404`, `state: "pending"`, a different user ID and a login GitHub does not accept are refused as non-members. Any other status, a network error, an unreadable body, no read credential, no obtainable installation token, or a `LOGIN_ORG` that is not a valid organization name are refused as unconfirmed, and the cause is logged.

## Scope

- Every sign-in and refresh through the Worker's OAuth authorization ([Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md)).
- Asking with an installation token needs the App's organization permission Members: read. Asking with `GITHUB_TOKEN` needs its owner to be an organization member and the token to be able to read organization membership.
- MCP calls on an already issued access token are not re-judged until the next refresh (the access token lives one hour). A user who changed their login is refused until they sign in again.

## Pass conditions

- **R-1** — `Liplus-Project` is asked by default, and the `LOGIN_ORG` value when set.
- **R-2** — At sign-in, the default organization is queried with the Worker's read token. Only an active membership with the same ID passes.
- **R-3** — Non-member and pending-invitation sign-ins get `access_denied` without a code; a sign-in whose membership cannot be confirmed is refused. After any of these refusals, with the GitHub token already obtained, the KV content is unchanged and the token appears in no response header.
- **R-4** — An already issued grant stops at its next refresh, and the grant itself is unchanged. An unconfirmed refresh is refused. A registered client's refresh gets the same check. Non-members get `invalid_grant`, unconfirmed checks 503.
- **R-5** — 404 is a non-member; 403, 401, 500, 502, network errors and unreadable bodies are unconfirmed. No credential, an invalid `LOGIN_ORG`, a login that is not an account name, or no obtainable installation token refuse without making the query.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/org-membership.test.ts` "defaults to Liplus-Project and takes LOGIN_ORG when set".
- **R-2** — `src/org-membership.test.ts` "asks the membership of the configured organization with the Worker's read token", "admits only an active membership of the same user id". `src/oauth-cimd.workers.test.ts` "asks the default organization with the Worker's read token at sign-in".
- **R-3** — `src/oauth-cimd.workers.test.ts` "refuses a non-member's sign-in with access_denied and no code", "refuses a pending invitation as it refuses a non-member", "refuses sign-in when membership cannot be confirmed", "stores nothing for a refused sign-in, the GitHub token included".
- **R-4** — `src/oauth-cimd.workers.test.ts` "stops an already issued grant at its next refresh, and leaves the grant untouched", "refuses a refresh when membership cannot be confirmed", "applies the same check to a registered client's refresh". `src/org-membership.test.ts` "answers a non-member's refresh with invalid_grant and an unconfirmed one with 503".
- **R-5** — `src/org-membership.test.ts` "reads 404 as not a member", "reads %i as unconfirmed" (403 / 401 / 500 / 502), "reads a network failure or an unreadable body as unconfirmed", "refuses without asking when no read credential is configured", "refuses without asking when LOGIN_ORG is not an organization name", "refuses without asking for a login that is not an account name", "refuses when the App installation token cannot be obtained".

## Implementation

- [src/org-membership.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/org-membership.ts) — organization resolution and membership check
- [src/oauth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/oauth.ts) — the check at sign-in and at refresh
