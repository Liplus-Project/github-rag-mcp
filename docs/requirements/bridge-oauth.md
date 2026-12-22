# Bridge authentication (local OAuth client)

## Purpose

Let the bridge running on the user's machine obtain and renew the Worker's access token with as few browser sign-ins as possible, without several bridge processes on the same machine breaking each other.

## Requirements

- **R-1 Choosing the client** — If the Worker's metadata shows `client_id_metadata_document_supported: true` and an https `issuer`, the bridge sends that authorization request once, without following redirects, before opening a browser. On `302` it uses the Worker's document ([Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md) R-2) as `client_id`. Any other response, an error, or a server without the advertisement falls back to Dynamic Client Registration and `oauth-client.json`. Using the document does not rewrite `oauth-client.json`.
- **R-2 Reusing a registration** — A cached registration is reused only when its redirect URI set contains every localhost callback URI this flow needs. Otherwise, or when it is malformed, the registration is replaced before authorization.
- **R-3 Shared token file** — Each time a credential is needed, the shared token file is read and updates saved by another process are taken in. A valid existing credential is used without opening a browser. Tokens and registrations are replaced atomically with complete files.
- **R-4 Never reusing an invalid token** — A token found invalid by a 401 or a refresh failure is not reused from memory or disk. A 401 invalidates the bearer that was sent and silently attempts a refresh. A refresh that returns the same invalid token is not adopted, and a newer token is not rejected. A token saved by another process during a refresh failure or an in-flight request is used, not overwritten.
- **R-5 Refresh client** — New token records keep the issuing `client_id`, and refresh uses that ID even after another process replaces the shared registration. Old records without a `client_id` use the shared registration. Tokens from a registered client refresh as that client; when they can no longer refresh, the next authorization re-runs client selection (R-1). A document token refused after the server stops advertising falls back to registration.
- **R-6 One shared authorization** — Concurrent calls share one browser flow, and waiting calls return promptly. Later calls can observe that flow's completion, failure or 5-minute timeout; a call after the timeout starts a new flow. No unhandled Promise rejection occurs.
- **R-7 Success page and secrecy** — The callback page shows success only after the token exchange and save have succeeded. Exchange or save failures and malformed responses never show success, and the next call can observe the failure. An invalid `state` does not complete the flow. Errors and logs never contain the token, code, state, verifier or authorization URL. A failure starting the listener or setting up registration closes the listener and allows a retry.

## Scope

- The npx bridge in `mcp-server/`, started over stdio by Claude Desktop, Claude Code and similar clients.
- MCP protocol and search semantics are unchanged.

## Pass conditions

- **R-1** — On an advertising server the document is used in place of registration, and refresh keeps that client ID. The probe is the real authorization request and does not follow its redirect. A failed or unexpected probe moves to registration. A server without the advertisement gets no probe.
- **R-2** — A registration containing every needed redirect URI (a superset included) is reused; a stale one from another port, one missing a URI, and a malformed one are replaced.
- **R-3** — A valid existing credential and a file updated by another process are used without a browser. The token and registration files are updated by swapping in another, finished file, and the old content is readable until the swap. A failed swap keeps the old content and leaves no temporary file.
- **R-4** — After a 401, the same disk token is excluded and a replacement placed by another process while pending is accepted. A 401 refreshes instead of reusing the rejected token. The bearer sent on a final retry is invalidated too, and a newer token is not rejected.
- **R-5** — After another process changes the registration, refresh still uses the issuing client. On an advertising server, an existing registered token and a record without a `client_id` stay on their respective clients.
- **R-6** — Concurrent calls start one browser flow and keep waiting on it. A timeout occurring after the pending caller returned is kept until observed, and a retry afterwards starts a new flow. A token from an authorization that completed late after a refresh failure is used on the next call.
- **R-7** — Success display waits for the exchange and save to finish. A late exchange failure is displayed as failure and observed on the next call. A save failure does not claim success. A timeout during exchange answers failure and discards a late result. An invalid `state` does not complete, and errors are sanitized.

## Verification

CI runs `npm test` in `mcp-server/` (`node --test`) (`.github/workflows/ci.yml`). In test names, `${name}` expands to the probe failure kinds (refuses the document, fails on the server side, answers without a redirect, cannot be reached) and the non-advertising metadata kinds (no advertisement, `false`, a non-boolean value, an http issuer, no issuer).

- **R-1** — `mcp-server/test/oauth.test.js` "an advertised document is used in place of registration, and refresh keeps that client id", "the probe asks the real authorization request without following its redirect", "registration takes over when an advertising server ${name}", "${name} goes straight to registration without a probe".
- **R-2** — `mcp-server/test/oauth-client-registration.test.js`, every test.
- **R-3** — `mcp-server/test/oauth.test.js` "valid existing credentials and another process's file update are used without a browser". `mcp-server/test/oauth-storage.test.js`, every test.
- **R-4** — `mcp-server/test/oauth.test.js` "401 excludes the same disk token and accepts another process's replacement while pending", "401 silently refreshes instead of reusing the rejected access token", "a rejected access token returned again by refresh is not adopted", "a 401 invalidates the bearer actually sent, including a final retry, without rejecting a newer token", "an external replacement during refresh failure is used without opening a browser", "refresh does not overwrite an external replacement saved while the request was in flight".
- **R-5** — `mcp-server/test/oauth.test.js` "refresh uses the token's issuing client even after another process changes registration", "an advertising server leaves an existing registered token on its issuing client", "an advertising server leaves a record without a client id on the shared registration", "a registered token that can no longer refresh moves to the document on its next authorization", "a document token refused after the server stopped advertising falls back to registration".
- **R-6** — `mcp-server/test/oauth.test.js` "concurrent calls start one browser flow and keep polling that same flow", "a timeout after the pending caller returned is retained until observed, then retry starts a new flow", "failed refresh followed by delayed authorization uses saved token on the next call", "a pending listener error is retained for the next call".
- **R-7** — `mcp-server/test/oauth.test.js` "browser success waits for token exchange and persisted credentials", "late token exchange failure shows failure and is observed on the next call", "storage failure does not claim success and safely reaches the next caller", "timeout during token exchange responds with failure and discards a late exchange result", "invalid state cannot complete a flow, and authorization errors are sanitized", "registration setup failure closes the callback listener and allows retry", "a malformed token exchange cannot display or persist success", "listener startup failure rejects promptly without an unhandled server error".

## Implementation

- [mcp-server/server/oauth.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/oauth.js) — authorization flow, token storage and refresh, client selection
- [mcp-server/server/oauth-client-registration.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/oauth-client-registration.js) — registration reuse check
- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/index.js) — bridge startup and authentication calls
