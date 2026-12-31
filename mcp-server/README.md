# github-rag-mcp

Stdio MCP proxy that bridges local MCP clients (Claude Desktop, Claude Code, etc.) to a remote [github-rag-mcp](https://github.com/Liplus-Project/github-rag-mcp) Cloudflare Worker for semantic and structured search over GitHub issues, pull requests, releases, documentation, GitHub Wiki pages, commit diffs, and comment / review surfaces (issue/PR top-level comments, PR review bodies, PR inline review comments).

This package is the **client-side proxy only**. The actual indexing pipeline (Vectorize + D1 FTS5 + Workers AI BGE-M3 + cross-encoder rerank) runs on the Worker. See the [main repository](https://github.com/Liplus-Project/github-rag-mcp) for architecture and self-hosting instructions.

## Breaking change: MCP protocol revision 2026-07-28

From this release the Worker serves **MCP protocol revision 2026-07-28 only**, with no compatibility lane for the previous revision.

- **Proxy versions older than this release stop working.** They open a session with `initialize`, which the Worker no longer answers. The failure is quiet: the proxy does not crash, it returns the protocol error as tool output text.
- **Restart Claude Desktop to pick up the new proxy.** `npx` resolves `@latest` at process start, so an already-running Claude Desktop keeps the copy it launched with however new the published version is. Quit it fully and reopen.
- **Pinning the proxy version leaves you stuck.** If your MCP client config pins a version older than this release, restarting does not help; remove the pin (or move it forward) first.

Nothing else changes for you: the proxy still speaks the same MCP dialect to Claude Desktop, and the same `search` tool with the same parameters.

## What this proxy does

- Speaks stdio MCP locally to your client (SDK v1, unchanged by the revision above).
- Forwards `tools/call` to the Worker's `/mcp` endpoint over MCP protocol revision 2026-07-28. That side is stateless: no `initialize` handshake and no session id — each call carries the revision's per-request envelope.
- Handles OAuth 2.1 with PKCE against the Worker (browser-based localhost callback).
- Caches access and refresh tokens under `~/.github-rag-mcp/` (mode `0600`).

## Requirements

- Node.js >= 18
- A reachable github-rag-mcp Worker (the public default is `https://github-rag-mcp.liplus.workers.dev`; you can also point at your own deployment)
- A web browser on the same machine (used once for OAuth authorization)

## Install / Run

The proxy is published to npm and exposes a `github-rag-mcp` binary.

Run directly with `npx` (no global install required):

```bash
npx github-rag-mcp
```

Or install globally:

```bash
npm install -g github-rag-mcp
github-rag-mcp
```

The first run opens a browser window to complete OAuth against the Worker. After authorization, tokens are stored under `~/.github-rag-mcp/` and refreshed automatically.

## Client configuration

### Claude Desktop / Claude Code

Add the server to your MCP client configuration. Example for Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "github-rag": {
      "command": "npx",
      "args": ["-y", "github-rag-mcp"],
      "alwaysLoad": true
    }
  }
}
```

To target a self-hosted Worker, set the `RAG_WORKER_URL` environment variable:

```json
{
  "mcpServers": {
    "github-rag": {
      "command": "npx",
      "args": ["-y", "github-rag-mcp"],
      "env": {
        "RAG_WORKER_URL": "https://your-worker.example.workers.dev"
      },
      "alwaysLoad": true
    }
  }
}
```

> **Note on `alwaysLoad`:** Recognized by Claude Code v2.1.121+ (released 2026-04-28). When set, the client loads this server's tools at session start instead of deferring them behind a `ToolSearch` round-trip — useful for retrieval servers used on every turn. Older clients (such as Claude Desktop) silently ignore the field, so it is safe to leave in place.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `RAG_WORKER_URL` | No | `https://github-rag-mcp.liplus.workers.dev` | Base URL of the Cloudflare Worker that exposes the MCP endpoint and OAuth metadata. |

OAuth client registration and tokens are stored in:

- `~/.github-rag-mcp/oauth-client.json` (dynamic client registration, when one is used)
- `~/.github-rag-mcp/oauth-tokens.json` (access + refresh tokens)

The proxy reuses a cached client registration only when it includes every
redirect URI required by the current localhost callback listener. Because the
listener uses a random port, a registration from a previous authorization may
be replaced automatically before the browser opens.

Delete these files to force a fresh authorization flow.

## Tools exposed

`search` covers every retrieval mode, alongside private `memory_history`, `record_source_use`, and `record_outcome` tools. Earlier builds split these across `get_issue_context`, `get_doc_content`, and `list_recent_activity`; those tools have been removed and their use cases now fold into the parameters of `search`.

| Tool | Description |
|---|---|
| `search` | Unified search across GitHub issues, pull requests, releases, repository documentation, **GitHub Wiki pages**, commit diffs, and comment / review surfaces. Four modes are selected by the parameter set: (1) **hybrid semantic search** — dense BGE-M3 over Vectorize + sparse BM25 over D1 FTS5, fused via RRF, then re-scored with the `bge-reranker-base` cross-encoder; (2) **time-ordered activity scan** — leave `query` empty and set `sort` to `updated_desc` / `created_desc`, optionally narrowed with `since` / `until`; (3) **doc / wiki content fetch** — set `include_content: true` to inline raw markup on top `doc` and `wiki_doc` rows; (4) **stored-content fetch** — pass `vector_ids` (the `vector_id` values carried by earlier results) to read back the body text the index holds for those exact rows, for every type and with no GitHub API call. That text is the indexed copy, truncated at the 8000-character ingest ceiling, so each row carries `content_truncated`; unknown ids land in `not_found` and the rest still return. Structured filters (`repo`, `state`, `labels`, `milestone`, `assignee`, `type`, `top_k`, `fusion`, `rerank`) apply in every mode except stored-content fetch, where the rows are named rather than selected. Search mode also accepts an opt-in `graph_expand` (with `graph_hops`, 1 or 2) that performs a GraphRAG expansion over the relationship graph (wiki Decision-Structure mentions and issue / PR `## Related Issues` lines) and returns related wiki entries and issues in a separate `graph_results` array, each with its `graph_from` seed (`owner/repo#n` for an issue / PR); it is off by default. By default, except with `fusion: "sparse_only"`, search mode also returns `cited_results`: up to 5 issues / PRs that the best-ranked issues / PRs cite, each with `cited_by`. |

The `type` filter accepts: `issue`, `pull_request`, `release`, `doc`, `wiki_doc`, `diff`, `issue_comment`, `pr_review`, `pr_review_comment`, or `all` (default).

`search` writes private retrieval history and has `readOnlyHint:false`. The three feedback tools provide bounded history, explicit selected/validated/used records, and confirmed path reinforcement with receipt-based correction/rollback. `use_memory` defaults false and only changes same-hop graph ordering. Include `server/search-schema.json` and `server/memory-tools.json` in shipped artifacts. See the [memory specification](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.md) for bounds, costs, migration 0008-before-deployment and the synthetic lifecycle. For the full parameter reference and examples, see the [main repository README](https://github.com/Liplus-Project/github-rag-mcp#search).

## Authentication flow

1. On first tool call, the proxy discovers OAuth metadata at `${RAG_WORKER_URL}/.well-known/oauth-authorization-server`.
2. It starts a one-shot localhost HTTP listener on a random port.
3. When the Worker advertises Client ID Metadata Document support and confirms it for this
   request, the proxy uses `<issuer origin>/oauth/client-metadata.json` as its client ID.
   Otherwise it performs Dynamic Client Registration (RFC 7591) if no compatible client
   is cached for the current localhost callback URIs. It then opens the browser to the
   Worker's authorization endpoint.
4. The Worker first shows a consent page naming the client and where the authorization
   goes (`127.0.0.1:<port>`, with a warning that this is a program on your computer).
   Approve only if you just started this from the proxy. After you approve there, and on
   GitHub if it asks, the Worker redirects to `http://127.0.0.1:<port>/callback` with an
   authorization code. Cancel ends the flow as an authorization failure, and so does
   signing in with a GitHub account that is not an active member of the organization the
   Worker admits (the Worker also re-checks membership at every refresh).
5. The proxy exchanges the code for tokens (PKCE S256) and saves them before the
   browser shows success. Exchange or storage failures show an authorization failure.
6. Subsequent calls read shared token storage, including another process's updates,
   and silently refresh when the token nears expiry. A `401` rejects the bearer
   actually sent, including the transport's final retry. Rejected access tokens and
   failed refresh credentials are excluded in that process; a fresh token from disk
   can still be used. New records retain the issuing client ID for refresh; older
   records use the shared client registration as a fallback.

While authorization is pending, tool calls return an authentication requirement
after a short wait. Retry after completing the browser flow: the running proxy
uses the saved tokens. A failed flow or five-minute timeout is reported on a later
call; retry again to start a new flow. Concurrent calls share one browser attempt.

The browser callback never leaves your machine; the authorization code is delivered directly to the local listener.

## Troubleshooting

- **Browser does not open.** Check that your system has a working default browser.
  The proxy does not log authorization URLs or credentials.
- **`redirect_uri is not associated with this application`.** Upgrade the
  proxy. Current versions replace cached client registrations whose redirect
  URI set does not cover the callback port selected for this authorization.
- **`OAuth callback timed out after 5 minutes`.** Retry the tool to start a new flow.
- **`Failed to reach worker`.** Check that `RAG_WORKER_URL` is correct and reachable from your machine.
- **`Unsupported protocol version`, or a tool that answers with a protocol error instead of results.** The proxy predates the 2026-07-28 flip. Quit Claude Desktop fully and reopen so `npx` fetches the current version; if your config pins a version, move the pin forward first.
- **Authentication required after authorizing.** Retry the tool after the browser
  confirms success. The running proxy reads the newly saved token; restarting or
  deleting credentials is not required for this recovery. A browser failure page
  means exchange or storage did not complete successfully.

## Links

- Source and architecture: <https://github.com/Liplus-Project/github-rag-mcp>
- Self-hosting the Worker: [docs/guides/installation.md](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.md)
- Architecture and requirements by feature: [docs/system/architecture.md](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/architecture.md)
- Issue tracker: <https://github.com/Liplus-Project/github-rag-mcp/issues>

## License

Apache-2.0. See the [LICENSE](https://github.com/Liplus-Project/github-rag-mcp/blob/main/LICENSE) and [NOTICE](https://github.com/Liplus-Project/github-rag-mcp/blob/main/NOTICE) files in the main repository.

Live inline doc/wiki bodies carry `github_live` provenance and a SHA-256 content version; stored fetch and graph bodies retain indexed-snapshot provenance. The source IDs distinguish those versions without archiving the live body.
