# Search feedback memory

## Purpose

Let the agent read back its search history, record which sources it selected, checked and used, strengthen only the relationship paths that actually helped, and reverse a strengthening later found to be wrong — without changing keyword ranking.

The detailed contract (bounds, IDs and versions, idempotency, errors, migration) is in [Private search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.md).

## Requirements

- **R-1 Saving traces** — A successful `search` (search mode, scan, content fetch, zero hits) saves a UTC trace and then returns `trace_id` and `feedback_available: true`. Each source (`same_entity.others` included) carries `source_id`, `provenance` and its current `activation`. Conversations, source bodies or titles, and credentials are not stored. `cited_results` entries are not sources of the trace ([Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md) R-9).
- **R-2 Per-user isolation** — The owner of the records is decided by the server from the numeric GitHub user ID in the verified OAuth props. Records are shared across that user's clients; another user's traces and confirmations answer `unknown_trace` / `unknown_confirmation`.
- **R-3 Reading history** — `memory_history` lists traces newest first; given a `trace_id`, it returns that trace's sources, stages, current activation, search settings and receipt audit. Both are paged; there is no way to read the whole history at once.
- **R-4 Recording stages** — `record_source_use` records stages in the order `selected` → `validated` → `used`. Every entry of one call is checked in one transaction; if any is rejected, nothing is kept. Resending with the same key and payload returns the same receipt; the same key with a different payload returns `idempotency_conflict`. Searching alone never counts as `used`.
- **R-5 Activation** — Activation decays with a 3600-second half-life. Each successful trace adds 0.1 to `retrieved` for every returned source; stages add 0.2 / 0.5 / 1.0 to `usage`. Each channel caps at 10, the total at 20.
- **R-6 Strengthening relationships** — `record_outcome` with `confirmed`, for sources recorded up to `used` in the same trace, strengthens only the 1–2 edges actually walked during the search, by 0.25 per edge per independent trace (capped at 5). One trace contributes to the same edge once. No shortcut from origin to endpoint, and no edge for sources reached by keyword only, is created.
- **R-7 Path verification** — An edge can be strengthened only when the indexed nodes at both walked ends match the edge's ends. For `mention`, both are Wiki pages of the edge's repository with matching slugs; for relation-label edges, both are issues / PRs with matching `owner/repo#n` and the source side in the edge's repository (the target may be in another repository). A path with any unverifiable edge is excluded from strengthening as a whole.
- **R-8 Reversal** — `corrected` / `rolled_back` names exactly one `confirmation_id` of the same trace and reverses only what that receipt added (its currently decayed value). Other traces' contributions remain.
- **R-9 Using what was learned** — `use_memory: true` re-orders relationship-graph candidates only within the same hop, by the sum of decayed path strength descending. Keyword ranks and scores do not change. Scan and fetch ignore it.
- **R-10 When nothing can be recorded** — On a partial retrieval failure or a save failure, search results are returned but no `trace_id` is issued; the response carries `memory_unavailable: true`, `feedback_available: false` and `memory_error` (`retrieval_incomplete` / `memory_save_failed`). A source whose identity or version cannot be resolved is excluded from recording on its own, with the reason shown (`memory_recording`); if no source resolves, `all_sources_unresolved` is returned and no trace is created. A genuine zero-hit search is saved as an empty trace.

## Scope

- MCP calls by signed-in users ([MCP surface](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.md), [Organization-only sign-in](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.md)).
- Strengthening works only on the edges of the [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md).
- Records are stored in the Durable Object's SQLite and are not deleted automatically.

## Pass conditions

- **R-1** — Zero-hit, scan and fetch successes each save a trace, and sources get `source_id`. Saved data holds no bodies or credentials.
- **R-2** — Different clients of the same user share receipts; other users cannot see them.
- **R-3** — Lists and details are returned in pages.
- **R-4** — A call that skips or reorders a stage is rolled back as a whole. Resending with the same key adds no activation; a different payload under the same key conflicts. Concurrent calls are serialised.
- **R-5** — After one half-life the value is halved, and caps are not exceeded. A clock going backwards does not increase values. The two channels move independently.
- **R-6** — `confirmed` on a two-edge path strengthens each edge by 0.25; re-confirmation and duplicates in the same trace add nothing. Keyword-only sources and zero hops create no edge. A contribution clipped by the cap reverses only the applied part.
- **R-7** — Verified edges of all five relation labels are kept in both directions, as are a cross-repository edge and a two-hop path through it. A path with only one verified edge is excluded entirely. Wiki mention edges are kept.
- **R-8** — After reversing the first contribution, the second remains.
- **R-9** — Before any strengthening (strength 0) the order equals `use_memory: false`. A strengthened candidate enters the bounded pool even when it was outside the old output cap.
- **R-10** — A save failure leaves neither trace nor activation behind. When one scan source fails, results return and no trace is saved. Only sources lacking identity are excluded; the rest are recorded.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/memory.workers.test.ts` "persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata". `src/memory-e2e.workers.test.ts` "source handles use canonical kind identity/version across all modes; optional fields never alter them".
- **R-2** — `src/memory.workers.test.ts` "persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata", "concurrent requests serialize and share same-principal receipts across clients".
- **R-3** — `src/memory.workers.test.ts` "persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata".
- **R-4** — `src/memory.workers.test.ts` "stage order, atomic batch rollback, exact retries, conflicts and replay never add activation", "concurrent requests serialize and share same-principal receipts across clients".
- **R-5** — `src/memory.workers.test.ts` "half-life, caps, backwards clock and independent activation channels".
- **R-6** — `src/memory.workers.test.ts` "real two-edge saved path, independent confirmation, duplicates, precise interleaved correction and audit", "never creates lexical/zero-hop edges; capped credit reverses only its applied delta". `src/memory-e2e.workers.test.ts` "search -> explicit used -> confirmed two-hop path -> corrected; source versions survive vector migration".
- **R-7** — `src/memory-api.test.ts` "keeps a verified %s edge in both traversal directions" (the five relation labels), "keeps a cross-repository edge, and a two-hop path through it", "excludes the whole path when only one of its edges is verified", "still keeps a wiki mention edge". `src/memory-e2e.workers.test.ts` "excludes unresolved graph intermediates and their paths but preserves safe credits and reversal".
- **R-8** — `src/memory.workers.test.ts` "real two-edge saved path, independent confirmation, duplicates, precise interleaved correction and audit".
- **R-9** — `src/memory-e2e.workers.test.ts` "learned same-hop candidate outside old output cap enters bounded pool; initial/default axes match".
- **R-10** — `src/memory.workers.test.ts` "save failures roll back trace and activation together". `src/memory-e2e.workers.test.ts` "memory failure emits no fabricated trace and input errors do not save a successful trace", "one failed scan surface returns retrieval but never saves a partial success trace", "preserves mixed fetch rows and saves only resolved sources with durable partial status", "keeps valid folded rows when a same_entity member lacks canonical identity". `src/memory-api.test.ts` "handles mixed axes and folded members independently, including invalid live versions", "does not classify an unexpected processing exception as an excluded source".

## Implementation

- [src/memory.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory.ts) — storage of traces, stages, activation, strengthening and reversal
- [src/memory-api.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-api.ts) — source identity from search results and path verification
- [src/memory-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-contract.ts) — tool contracts
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — tool registration and `use_memory`
