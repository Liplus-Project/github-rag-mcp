# Overall architecture

What `github-rag-mcp` holds and which part does which job. What each feature must satisfy is owned by the pages under `docs/requirements/`; why the current shape was chosen is in `docs/records/`. The overall stance is in [Memory Philosophy](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/1-memory-philosophy.md).

## What it is for

An MCP server that lets AI agents retrieve GitHub project state. It is not a record of conversations: it exists to recover the state the next correct action needs. When an agent has to act, it pulls back the relevant slice of that state by searching.

| GitHub artifact | State it preserves |
|---|---|
| Issues (body and labels) and their comments | Requirements, open decisions, judgments, task state |
| Pull requests and reviews | Implementation, review and CI state |
| Repository docs | Stabilized understanding |
| Releases | Shipped checkpoints |
| Commit diffs | What was decided and changed at that time, including deleted files and files other than `.md` |
| Wiki | Pages such as judgment records |

- The source of truth is on GitHub in every case and stays human-readable. This system is an index over it and does not replace it.
- It adds no speculation or decoration that changes the meaning of an artifact, and drops no constraint, decision or current status that another agent or session needs to continue safely.
- Its counterpart, [github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp), covers being told about changes (push). This repository covers pulling back durable state (retrieval).

## How the parts connect

```text
MCP client -- stdio -- npx bridge (mcp-server/) -- POST /mcp -----------+
GitHub webhooks -- POST /webhooks/github -------------------------------+
Cron Triggers (4 per hour) ---------------------------------------------+
Repair by a human or an AI -- POST /admin/* ----------------------------+
                                                                        v
                         Cloudflare Worker (src/index.ts)
                         MCP server, webhook receiver, cron poller,
                         embedding pipeline, retrieval, OAuth provider
                                         |
    +-------------------+----------------+-----------------+----------------------+
    v                   v                v                 v                      v
Vectorize           D1 (DB_FTS)      Durable Object    Workers AI             KV (OAUTH_KV)
dense index         FTS5 / BM25      IssueStore        bge-m3 (embedding)     OAuth clients,
1024d, cosine       relation edges   structured store, bge-reranker-base      grants, tokens
                    doc full text    watermarks,       (rerank)
                                     feedback memory
```

The only outbound hosts are GitHub's (`api.github.com`, `github.com`, `raw.githubusercontent.com`) and the Worker's own zone ([Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md) R-10).

## Parts and their jobs

| Part | Job | Main code |
|---|---|---|
| MCP server | Takes authenticated requests, exposes `search` and the feedback tools, and returns state in a form an agent can use directly | `src/mcp.ts`, `src/search-contract.ts`, `src/memory-contract.ts` |
| Webhook receiver | Verifies signature and source, and reflects changes into the index at once (the fast path) | `src/webhook.ts`, `src/github-ip.ts` |
| Cron poller | Converges after missed deliveries, for a new repository's history, and after transient failures (slower, but certain) | `src/poller.ts`, `src/run-budget.ts` |
| Embedding pipeline | Builds inputs, detects changes, embeds, and writes both indexes and the structured store. Webhook, cron and repair share it | `src/pipeline/` |
| Vectorize | Dense retrieval. Not a source of truth | — |
| D1 | Sparse retrieval, stored bodies, relation edges, document full text | `src/fts.ts`, `src/graph.ts`, `src/doc-sparse.ts`, `migrations/` |
| `IssueStore` (Durable Object) | Change-detection baselines, the source of the activity scan, watermarks, feedback memory. One instance for all repositories | `src/store.ts`, `src/memory.ts` |
| Retrieval | Dense and sparse in parallel, fusion, rerank, aggregation, the relation axis | `src/mcp.ts`, `src/rerank.ts`, `src/aggregate.ts`, `src/scan.ts`, `src/fetch.ts`, `src/matched-context.ts` |
| OAuth provider | Sign-in, consent page, organization check, token issuance | `src/index.ts`, `src/oauth.ts`, `src/consent.ts`, `src/client-metadata.ts`, `src/org-membership.ts` |
| GitHub reads | Reads GitHub with the token of an organization-owned App | `src/github-app-auth.ts` |
| npx bridge | Speaks stdio to the client and HTTP to the Worker, and handles sign-in | `mcp-server/` |

The details are split into [Ingestion architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.md), [Storage architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.md), [Search architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.md) and [Access architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.md).

## Features and parts

| Feature | Architecture page | Reasons page |
|---|---|---|
| [Webhook ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.md), [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md), [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md), [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md), [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) | [Ingestion architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.md) | [Ingestion decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.md) |
| [Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md), [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md), [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md) | [Storage architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.md), [Search architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.md) | [Search decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.md) |
| [Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md), [Rerank](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.md), [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md), [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md), [Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md), [Search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.md) | [Search architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.md) | [Search decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.md) |
| [MCP surface](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.md), [Worker OAuth authorization](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.md), [Organization-only sign-in](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.md), [Bridge authentication](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.md), [Worker GitHub access](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.md) | [Access architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.md) | [Access decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/access-decisions.md) |
| [Release artifact version and publishing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.md) | [Installation guide](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.md) | — |

## Deployment assumptions

- One Worker, written in TypeScript, is shared by the whole organization. Each user runs their own bridge.
- One deployment follows every repository listed in `POLL_REPOS`, which grows by ordinary config commits.
- The D1 schema is managed through `migrations/`. Numbers 0003 and 0004 are vacant and are not to be used.
- It uses Workers, Vectorize, D1, Workers AI, Durable Objects (SQLite) and KV. The managed AI Search is not used.
- Setup steps and settings are in the [Installation guide](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.md).

## Platform constraints and how they are absorbed

| Constraint | How it is absorbed |
|---|---|
| The number of requests one invocation may issue is limited, Workers AI calls included | Embeddings are batched, and work stops short of the limit under the run budget ([Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-2) |
| A large first sync can exceed the CPU limit | Work is cut by pages and counts, and resumes from watermarks and cursors |
| A Durable Object loses its memory on a deploy or a code update | Progress and records live in SQLite. Whatever can be re-read from GitHub can be re-read from both the webhook and cron. What cannot is listed in [Storage architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.md), "What can be rebuilt after a loss" |
| Workers AI Free stops at 10,000 neurons per day and D1 Free at a daily number of rows read and written. Going over returns errors and does not turn into charges (checked 2026-12-29 in Cloudflare's pricing docs) | Running past a limit is not expected. Items that failed to embed stay visibly incomplete, and the next run retries them |
| Vectorize Free caps queried dimensions per month and stored dimensions. What happens beyond them is not documented (checked 2026-12-29) | Same as above |

## Docs and the Wiki mirror

- Every top-level `docs/*.md` is copied to the GitHub Wiki under the same name. The Wiki mirrors `docs/` and is not a source.
- Nested docs (`docs/requirements/`, `docs/system/`, `docs/records/`) are copied under the names written in `docs/wiki/pages.tsv` (`<folder>-<file name>`).
- The upper part of the Wiki sidebar is copied from `docs/wiki/_Sidebar-head.md`, which lists every nested page.
- Links out of a nested doc and links into one are absolute `https://github.com/Liplus-Project/github-rag-mcp/blob/main/...` URLs, so they also resolve from the Wiki.
- A PR that adds, renames or removes a nested doc updates `pages.tsv` and `_Sidebar-head.md` in the same PR.
