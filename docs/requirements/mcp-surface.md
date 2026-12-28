# MCP surface (protocol revision and tool contract)

## Purpose

Let an AI agent call the Worker's MCP tools through the local bridge and pull back indexed GitHub state.

## Requirements

- **R-1 Single protocol revision** — The Worker serves MCP protocol revision `2026-07-28` only. A request missing the per-request `_meta` that this revision requires (protocol version and client capabilities), a 2025-era `initialize` included, receives an unsupported-protocol-version error that names the revision served. No compatibility lane answers it.
- **R-2 No sessions** — Each request is handled by a server assembled for that request. No `mcp-session-id` is issued. User identity is taken from the OAuth props of the request being handled.
- **R-3 Tools exposed** — Exactly four tools are exposed: `search`, `memory_history`, `record_source_use`, `record_outcome`.
- **R-4 Source of the tool contract** — Input/output schemas, defaults, bounds, descriptions and annotations are owned by the Worker's contract. The bridge ships JSON generated from it and answers `tools/list` from that JSON, with no authentication or network needed. The shipped JSON and the contract the Worker actually serves match down to nested schemas.
- **R-5 Bridge pins the revision** — The bridge does not negotiate; it pins `2026-07-28` when talking to the Worker. It connects with POST only and never sends `initialize`.
- **R-6 Server instructions lead with when to search** — The server instructions, which every client session reads, open with the moments to search: when asked why something was decided or built the way it is; when a settled topic or design choice is revisited or an existing rule is challenged or proposed to change; before promoting an issue to ready (similar issues and past judgments); before asserting a past fact from memory. The usage-recording protocol (trace, `memory_recording`, `record_source_use` stages, `record_outcome`, idempotency) is carried by the tool descriptions — the `search` description and the `record_*` descriptions — and not by the instructions, which do not ask the session to record usage. The bridge serves the same instructions to its client.

## Scope

- MCP clients that reach the Worker through the npx bridge (`mcp-server/`). The bridge's package declares stdio as its only transport, so no third-party client negotiates a revision with the Worker directly.
- The surface the bridge presents to its client (Claude Desktop and others) stays on the 2025 line and is outside these requirements.
- An older bridge pinned to another revision stops working under R-1.

## Pass conditions

- **R-1** — A request without `_meta`, and a 2025-era `initialize`, receive an error naming `2026-07-28`, and no tool runs.
- **R-2** — No request in the bridge–Worker exchange carries `mcp-session-id`, and tools can be called without establishing a session.
- **R-3** — `tools/list` returns exactly the four tools.
- **R-4** — The shipped JSON's input/output schemas and descriptions equal the Worker contract, and equal the schemas and annotations the Worker actually serves. Any mismatch fails CI. A bridge started with no saved token returns the shipped contract from `tools/list` without connecting anywhere or opening a browser.
  - On failure: changing the contract without regenerating the JSON fails the CI schema-drift check.
- **R-5** — Every request the bridge sends is a POST, the first is `server/discover`, none is `initialize`, and each carries `2026-07-28` in `_meta`.
- **R-6** — The instructions the Worker serves begin with the moments to search and contain none of the recording-protocol terms (`idempotency_key`, `record_source_use`, `record_outcome`, `memory_unavailable`); the `search` description begins with the recording protocol on both the Worker and the bridge; the shipped JSON carries both texts equal to the Worker contract.

## Verification

CI runs the root `npm test` (vitest for everything except `*.workers.test.ts`, which run under the workers vitest config) and `npm test` in `mcp-server/` (`node --test`). Schema drift is checked by `node scripts/check-schema-drift.mjs` (`.github/workflows/ci.yml`).

- **R-1** — `src/mcp-stateless-contract.test.ts` "rejects the pre-flip bridge instead of serving it a compatibility lane".
- **R-2** — `src/mcp-stateless-contract.test.ts` "serves the bridge's pinned client without a session handshake".
- **R-3** — `src/mcp-stateless-contract.test.ts` "serves the bridge's pinned client without a session handshake" (the tool-name list).
- **R-4** — `src/memory-contract.test.ts` "mirrors exact nested input/output schemas and descriptions", "serves all schemas, instructions and truthful annotations over the real protocol" (run in CI by `scripts/check-schema-drift.mjs`). `mcp-server/test/tools-list-offline.test.js` "the shipped bridge answers tools/list without credentials or network".
- **R-5** — `src/mcp-stateless-contract.test.ts` "serves the bridge's pinned client without a session handshake".
- **R-6** — `src/memory-contract.test.ts` "leads the server instructions with when to search, leaving the recording protocol to the tool descriptions", "serves all schemas, instructions and truthful annotations over the real protocol", "mirrors exact nested input/output schemas and descriptions".

## Implementation

- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — MCP server and tool registration
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/mcp` routing
- [src/search-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/search-contract.ts) — `search` input/output contract
- [src/memory-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-contract.ts) — feedback memory tool contracts
- [scripts/generate-tool-contracts.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/generate-tool-contracts.mjs) — generation of the shipped JSON
- [scripts/check-schema-drift.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/check-schema-drift.mjs) — contract equality check
- [mcp-server/server/remote-client.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/remote-client.js) — bridge-to-Worker connection
- [mcp-server/server/tools.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/tools.js) — bridge tool list
