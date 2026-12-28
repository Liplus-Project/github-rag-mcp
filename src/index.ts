/**
 * Cloudflare Worker entrypoint for github-rag-mcp
 *
 * Routes (handled by OAuthProvider wrapper):
 *   /.well-known/oauth-authorization-server -- RFC 8414 metadata discovery
 *   /oauth/register  -- RFC 7591 dynamic client registration
 *   /oauth/token     -- Token issuance and refresh
 *
 * Routes (OAuth-protected API, validated by OAuthProvider):
 *   POST /mcp  -- MCP server (protocol revision 2026-07-28, stateless)
 *
 * Routes (defaultHandler, no OAuth token required):
 *   POST /webhooks/github -- GitHub webhook receiver (IP allowlist + signature verification)
 *   GET /oauth/authorize  -- Validate the client's request, send the browser to the consent page
 *   GET|POST /oauth/consent -- Show client and redirect URI host; an approval goes on to GitHub
 *   GET /oauth/callback   -- GitHub OAuth callback
 *   GET /oauth/client-metadata.json -- Client ID Metadata Document of the bridge
 *   POST /admin/reset-hashes?repo=owner/repo  -- Reset hashes and watermarks to trigger full re-embedding (requires GITHUB_TOKEN header)
 *   POST /admin/diff-watermark?repo=owner/repo&since=ISO8601[&phase=forward|backfill] -- Rewind the commit-diff poller watermark (requires GITHUB_TOKEN header)
 *   POST /admin/backfill-fts-segments[?repo=owner/repo][&cursor=N][&limit=N] -- Re-segment one batch of natural-language FTS rows (requires GITHUB_TOKEN header)
 *   POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG] -- Walk one batch of a repo's wiki without waiting for the :45 cron (requires GITHUB_TOKEN header)
 *   POST /admin/purge-repo?repo=owner/repo[&dry_run=true][&limit=N] -- Remove everything indexed under a repository name no longer polled (requires GITHUB_TOKEN header)
 *   POST /admin/purge-legacy-vectors?repo=owner/repo[&dry_run=true][&surface=doc][&limit=N][&cursor=N] -- Delete pre-migration doc vectors the reap cannot name (requires GITHUB_TOKEN header)
 *   POST /admin/backfill-issue-state?repo=owner/repo[&dry_run=true][&limit=N][&cursor=N] -- Close indexed issue/PR rows GitHub no longer lists as open (requires GITHUB_TOKEN header)
 *   POST /admin/backfill-issue-index?repo=owner/repo[&dry_run=true][&limit=N][&cursor=N] -- Index the issue/PR numbers missing from search_docs (requires GITHUB_TOKEN header)
 *
 * Durable Objects:
 *   IssueStore   -- Issue/PR/wiki state store (SQLite-backed)
 *
 * Cron Trigger:
 *   Hourly (fallback) -- poll GitHub API for issue/PR updates, generate embeddings, upsert vectors
 */

import { backfillSourceIdentities } from "./backfill-source-identities.js";
import { handleDocSparseAdmin } from "./backfill-doc-sparse.js";
import type { Env } from "./types.js";
import {
  createOAuthProvider,
  handleAuthorize,
  handleConsent,
  handleGitHubCallback,
  readGitHubProps,
  readOAuthHelpers,
  writeMcpProps,
} from "./oauth.js";
import { CLIENT_METADATA_PATH, handleClientMetadata } from "./client-metadata.js";
import { CONSENT_PATH } from "./consent.js";
import { handleScheduled, parsePollRepos, pollWiki } from "./poller.js";
import { RunBudget } from "./run-budget.js";
import { handleWebhook } from "./webhook.js";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createRagMcpServer } from "./mcp.js";
import { backfillIssueEdges, backfillWikiEdges } from "./graph.js";
import { MAX_EMBEDDING_INPUT_CHARS } from "./pipeline/embedding.js";
import { backfillNatSegments } from "./fts.js";
import {
  DEFAULT_PURGE_LIMIT,
  MAX_PURGE_LIMIT,
  purgeLegacyDocVectors,
} from "./purge-legacy.js";
import { DEFAULT_REPO_PURGE_LIMIT, MAX_REPO_PURGE_LIMIT, purgeRepo } from "./purge-repo.js";
import {
  DEFAULT_ISSUE_STATE_LIMIT,
  MAX_ISSUE_STATE_LIMIT,
  backfillIssueState,
} from "./backfill-issue-state.js";
import {
  DEFAULT_INDEX_BACKFILL_LIMIT,
  MAX_INDEX_BACKFILL_LIMIT,
  backfillIssueIndex,
} from "./backfill-issue-index.js";

// Durable Object: issue/PR state store (SQLite-backed)
export { IssueStore } from "./store.js";

/**
 * MCP handler for the 2026-07-28 stateless core (issue #224).
 *
 * `legacy: "reject"` is the single-lane decision made literal: 2025-era
 * traffic (`initialize` + `mcp-session-id`) is answered with the
 * unsupported-protocol-version error naming the one revision this endpoint
 * serves, rather than being routed to a compatibility lane. There is no
 * fallback path to go stale.
 *
 * The handler is memoized per `env` rather than built at module scope, because
 * the server factory needs the bindings and `env` only exists inside `fetch`.
 * A Worker isolate sees one `env`, so this resolves to a single handler in
 * practice; the WeakMap states that rather than assuming it.
 *
 * Per-request user identity does NOT come through here. The handler reads
 * `ctx.props` (rewritten below) and republishes it per request, which
 * `mcp.ts` reads back via `getMcpAuthContext()`.
 */
const mcpHandlers = new WeakMap<Env, StatelessMcpHandler>();

function getMcpHandler(env: Env): StatelessMcpHandler {
  let handler = mcpHandlers.get(env);
  if (!handler) {
    handler = createMcpHandler(() => createRagMcpServer(env), {
      route: "/mcp",
      legacy: "reject",
    });
    mcpHandlers.set(env, handler);
  }
  return handler;
}

/**
 * Inner handler -- processes requests after OAuthProvider routing.
 *
 * For API routes (/mcp): OAuthProvider has already validated the
 * access token and set ctx.props with GitHubUserProps.
 *
 * For default routes: OAuthProvider passes through without token validation.
 * env.OAUTH_PROVIDER is set with OAuthHelpers for the authorize/callback flow.
 */
const innerHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && ["/admin/backfill-doc-sparse", "/admin/doc-sparse-stats"].includes(url.pathname)) {
      return handleDocSparseAdmin(request, env);
    }

    // -- GitHub webhook receiver (IP allowlist + signature verification) --
    if (request.method === "POST" && url.pathname === "/webhooks/github") {
      return handleWebhook(request, env);
    }

    // Bounded repair from existing canonical DO event IDs; no GitHub fetch or embedding.
    if (request.method === "POST" && url.pathname === "/admin/backfill-source-identities") {
      if (!env.GITHUB_TOKEN || request.headers.get("GITHUB_TOKEN") !== env.GITHUB_TOKEN) return new Response("Unauthorized", { status: 401 });
      try {
        const result = await backfillSourceIdentities(env.DB_FTS, env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global")), { repo: url.searchParams.get("repo") ?? "", cursor: url.searchParams.get("cursor") ?? undefined, limit: Number(url.searchParams.get("limit") ?? 50) });
        return Response.json(result);
      } catch { return Response.json({ error: "Identity backfill failed; cursor unchanged" }, { status: 400 }); }
    }

    // -- Admin: reset hashes and watermarks to trigger full re-embedding on next cron --
    // POST /admin/reset-hashes?repo=owner/repo
    // Resets: every surface's change-detection state (IssueStore.resetForReEmbed),
    //         and the D1 FTS5 search_docs rows of every type for the repo.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/reset-hashes") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      // Proxy to IssueStore Durable Object POST /reset-hashes
      const storeId = env.ISSUE_STORE.idFromName("global");
      const storeStub = env.ISSUE_STORE.get(storeId);
      const storeResp = await storeStub.fetch(
        new Request(
          `http://store/reset-hashes?repo=${encodeURIComponent(repo)}`,
          { method: "POST" },
        ),
      );
      const storeBody = await storeResp.text();

      // Also clear the D1 FTS5 sparse index for this repo. The delete trigger on
      // search_docs fans out to the FTS5 virtual tables automatically.
      let ftsDeleted = 0;
      try {
        const ftsResult = await env.DB_FTS
          .prepare(`DELETE FROM search_docs WHERE repo = ?`)
          .bind(repo)
          .run();
        ftsDeleted = ftsResult.meta?.changes ?? 0;
      } catch (err) {
        console.error(
          `Failed to clear D1 FTS5 rows for ${repo}:`,
          err instanceof Error ? err.message : String(err),
        );
      }

      // Merge the FTS5 reset count into the JSON response when possible.
      let mergedBody: string = storeBody;
      try {
        const parsed = JSON.parse(storeBody) as Record<string, unknown>;
        parsed.ftsRowsDeleted = ftsDeleted;
        mergedBody = JSON.stringify(parsed);
      } catch {
        // storeBody was not JSON — just return it verbatim.
      }

      return new Response(mergedBody, {
        status: storeResp.status,
        headers: { "Content-Type": "application/json" },
      });
    }

    // -- Admin: backfill graph edges for a repo's already-indexed items --
    // POST /admin/backfill-edges?repo=owner/repo  (requires GITHUB_TOKEN header)
    // Re-extracts mention edges from each wiki_doc row's stored content (no GitHub
    // refetch) and writes them to doc_edges. One-off after deploy; live indexing
    // keeps edges current thereafter.
    // POST /admin/backfill-edges?repo=owner/repo&kind=issue[&cursor=N][&limit=N]
    // does the same for the related-issue and cites edges from the stored issue / PR
    // bodies (issues #307, #404), one batch per call: pass `nextCursor` back until `done`.
    if (request.method === "POST" && url.pathname === "/admin/backfill-edges") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      const kind = url.searchParams.get("kind") ?? "wiki";
      if (kind !== "wiki" && kind !== "issue") {
        return new Response("kind must be wiki or issue", { status: 400 });
      }

      if (kind === "issue") {
        const rawCursor = url.searchParams.get("cursor");
        const cursor = rawCursor === null ? 0 : Number(rawCursor);
        if (!Number.isInteger(cursor) || cursor < 0) {
          return new Response("cursor must be a non-negative integer", { status: 400 });
        }
        // One D1 batch per item, so the batch size bounds the call's subrequests.
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          return new Response("limit must be an integer in 1..200", { status: 400 });
        }
        try {
          const result = await backfillIssueEdges(env.DB_FTS, repo, {
            cursor,
            limit,
            maxChars: MAX_EMBEDDING_INPUT_CHARS,
          });
          return new Response(
            JSON.stringify({
              repo,
              kind,
              cursor,
              limit,
              ...result,
              done: result.nextCursor === null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        } catch (err) {
          return new Response(
            JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }
      }

      try {
        const result = await backfillWikiEdges(env.DB_FTS, repo, {
          maxChars: MAX_EMBEDDING_INPUT_CHARS,
        });
        return new Response(JSON.stringify({ repo, ...result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- Admin: re-segment the natural-language FTS rows (one batch per call) --
    // POST /admin/backfill-fts-segments[?repo=owner/repo][&cursor=N][&limit=N]
    // Migration 0006 seeds `content_fts` with a copy of the raw content because the
    // Intl.Segmenter split only exists in JS. This walks the nat rows in rowid order
    // and rewrites the ones that are still unsegmented. Call it repeatedly, passing
    // the returned `nextCursor` back, until `done` is true. Safe to restart from the
    // beginning: rows already segmented are skipped without a write.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/backfill-fts-segments") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo") ?? undefined;

      const rawCursor = url.searchParams.get("cursor");
      const cursor = rawCursor === null ? 0 : Number(rawCursor);
      if (!Number.isInteger(cursor) || cursor < 0) {
        return new Response("cursor must be a non-negative integer", { status: 400 });
      }

      // Capped because each row carries up to MAX_EMBEDDING_INPUT_CHARS of text and
      // every rewrite fans out to the FTS5 index through the UPDATE trigger.
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return new Response("limit must be an integer in 1..200", { status: 400 });
      }

      try {
        const result = await backfillNatSegments(env.DB_FTS, { limit, cursor, repo });
        return new Response(
          JSON.stringify({
            repo: repo ?? null,
            cursor,
            limit,
            scanned: result.scanned,
            updated: result.updated,
            nextCursor: result.nextCursor,
            done: result.nextCursor === null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- Admin: walk one batch of a repo's wiki immediately --
    // POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG]
    // The `:45` cron reaches every page eventually (the poller resumes from a
    // stored cursor), but a fresh index or a bulk wiki import would take
    // ceil(pages / 20) hours to land. This runs the same poll pass on demand
    // with an explicit fetch budget, sharing the cron's cursor so the two
    // advance one another. Call it repeatedly until `done` is true — `done`
    // means the cursor completed a lap of the enumeration, which takes
    // ceil(pages / limit) calls rather than one (issue #188). Passing
    // `cursor=` (empty) restarts the walk *and the lap* at the head.
    // Each call is its own Worker invocation, hence its own subrequest budget.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/backfill-wiki") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      // Bounded for the same reason the cron cap exists (issue #130). The call's
      // own `RunBudget` may stop it earlier; the cursor resumes there.
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 20 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 40) {
        return new Response("limit must be an integer in 1..40", { status: 400 });
      }

      // Absent = continue from the stored cursor. Present (even empty) = start
      // the walk there, so `cursor=` means "restart from the head".
      const cursor = url.searchParams.get("cursor") ?? undefined;

      const storeId = env.ISSUE_STORE.idFromName("global");
      const storeStub = env.ISSUE_STORE.get(storeId);
      try {
        const budget = new RunBudget();
        const summary = await pollWiki(
          repo,
          budget.meter(env),
          budget.meterStore(storeStub),
          { fetchBudget: limit, cursor },
          budget,
        );
        return new Response(
          JSON.stringify({ ...summary, done: summary.wrapped }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- Admin: move a commit-diff poller watermark (gap recovery / stall release) --
    // POST /admin/diff-watermark?repo=owner/repo&since=2026-07-06T00:00:00Z[&phase=forward|backfill]
    // Rewinds (or advances) the diff poller's watermark so the next `:30` cron
    // re-covers the period from `since`. The forward phase then walks that
    // period oldest-first, MAX_DIFF_COMMITS_FORWARD_PER_RUN commits per run,
    // without skipping anything (issue #178).
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/diff-watermark") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      const since = url.searchParams.get("since");
      if (!since) {
        return new Response("missing since query parameter", { status: 400 });
      }
      const sinceTime = Date.parse(since);
      if (Number.isNaN(sinceTime)) {
        return new Response("since is not a parseable timestamp", { status: 400 });
      }
      const lastPolledAt = new Date(sinceTime).toISOString();

      const phase = url.searchParams.get("phase") ?? "forward";
      if (phase !== "forward" && phase !== "backfill") {
        return new Response("phase must be forward or backfill", { status: 400 });
      }
      const key = phase === "backfill" ? `diffs_backfill:${repo}` : `diffs:${repo}`;

      const storeId = env.ISSUE_STORE.idFromName("global");
      const storeStub = env.ISSUE_STORE.get(storeId);
      const storeResp = await storeStub.fetch(
        new Request("http://store/watermark", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repo: key, lastPolledAt }),
        }),
      );
      if (!storeResp.ok) {
        return new Response(
          JSON.stringify({ error: await storeResp.text() }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({ repo, phase, watermarkKey: key, lastPolledAt }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // -- Admin: remove everything indexed under a repository name no longer polled --
    // POST /admin/purge-repo?repo=owner/repo[&dry_run=true][&limit=N]
    // For the old name of a renamed repository (issue #377). Irreversible, so a name in
    // POLL_REPOS is refused. Call repeatedly until `done` is true.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/purge-repo") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }
      if (parsePollRepos(env).some((polled) => polled.toLowerCase() === repo.toLowerCase())) {
        return new Response("repo is in POLL_REPOS; remove it there first", { status: 409 });
      }

      const rawDryRun = url.searchParams.get("dry_run") ?? "false";
      if (rawDryRun !== "true" && rawDryRun !== "false") {
        return new Response("dry_run must be true or false", { status: 400 });
      }
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? DEFAULT_REPO_PURGE_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPO_PURGE_LIMIT) {
        return new Response(`limit must be an integer in 1..${MAX_REPO_PURGE_LIMIT}`, { status: 400 });
      }

      try {
        return Response.json(await purgeRepo(repo, env, { dryRun: rawDryRun === "true", limit }));
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    // -- Admin: purge pre-migration doc vectors that no delete path can name --
    // POST /admin/purge-legacy-vectors?repo=owner/repo[&dry_run=true][&surface=doc][&limit=N][&cursor=N]
    // Body (optional): {"paths": ["path/one.md", ...]} — files already gone from
    // the tree, whose legacy IDs nothing left in the worker can enumerate.
    // Rebuilds the pre-`215e2e2` ID (`{repo}#doc-{path}`) for each candidate path
    // and deletes it. No re-embedding: this is a cleanup, not a rebuild
    // (issue #204).
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/purge-legacy-vectors") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      // doc is the only surface with confirmed legacy orphans. The migration
      // changed every surface's ID scheme, but `updated_at` means something
      // different per type, so the other surfaces could not be judged from the
      // observed data — they stay out of scope until measured (issue #204).
      const surface = url.searchParams.get("surface") ?? "doc";
      if (surface !== "doc") {
        return new Response(
          "surface must be doc — the only surface with confirmed legacy orphans",
          { status: 400 },
        );
      }

      const dryRun = url.searchParams.get("dry_run") === "true";

      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? DEFAULT_PURGE_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PURGE_LIMIT) {
        return new Response(`limit must be an integer in 1..${MAX_PURGE_LIMIT}`, {
          status: 400,
        });
      }

      const rawCursor = url.searchParams.get("cursor");
      const cursor = rawCursor === null ? 0 : Number(rawCursor);
      if (!Number.isInteger(cursor) || cursor < 0) {
        return new Response("cursor must be a non-negative integer", { status: 400 });
      }

      let paths: string[] = [];
      const rawBody = await request.text();
      if (rawBody.trim() !== "") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return new Response("body must be JSON when present", { status: 400 });
        }
        const candidate = (parsed as { paths?: unknown }).paths;
        if (candidate !== undefined) {
          if (
            !Array.isArray(candidate) ||
            candidate.some((p) => typeof p !== "string" || p === "")
          ) {
            return new Response("paths must be an array of non-empty strings", {
              status: 400,
            });
          }
          paths = candidate as string[];
        }
      }

      try {
        const summary = await purgeLegacyDocVectors(repo, env, {
          dryRun,
          limit,
          cursor,
          paths,
        });
        return new Response(JSON.stringify(summary), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- Admin: close indexed issue / PR rows GitHub no longer lists as open --
    // POST /admin/backfill-issue-state?repo=owner/repo[&dry_run=true][&limit=N][&cursor=N]
    // Repairs rows indexed while the item was open, whose state mirror never landed
    // (issue #209). No embedding: the state comes from one `state=open` listing, the
    // sparse side is an UPDATE, and the dense side re-upserts the existing values with
    // only `state` replaced. `/admin/reset-hashes` cannot be used for this — it would
    // trigger a full re-embedding of the repo.
    // Call repeatedly, passing the returned `nextCursor` back, until `done` is true.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/backfill-issue-state") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      const dryRun = url.searchParams.get("dry_run") === "true";

      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? DEFAULT_ISSUE_STATE_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ISSUE_STATE_LIMIT) {
        return new Response(`limit must be an integer in 1..${MAX_ISSUE_STATE_LIMIT}`, {
          status: 400,
        });
      }

      const rawCursor = url.searchParams.get("cursor");
      const cursor = rawCursor === null ? 0 : Number(rawCursor);
      if (!Number.isInteger(cursor) || cursor < 0) {
        return new Response("cursor must be a non-negative integer", { status: 400 });
      }

      try {
        const summary = await backfillIssueState(repo, env, { dryRun, limit, cursor });
        return new Response(JSON.stringify(summary), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- Admin: index the issue / PR numbers missing from the retrieval surfaces --
    // POST /admin/backfill-issue-index?repo=owner/repo[&dry_run=true][&limit=N][&cursor=N]
    // Fills the gap the poller's watermark left behind (issue #210). Walks the repo's
    // issue-number space, finds the numbers with no `search_docs` issue / PR row, and
    // ingests them. Unlike `/admin/backfill-issue-state` this embeds, so every candidate
    // carries the full ingest fan-out (2 external requests, measured — see
    // `DEFAULT_INDEX_BACKFILL_LIMIT`); unlike `/admin/reset-hashes` it re-embeds only the
    // missing items rather than the whole repository.
    // `dry_run=true` measures the gap over the scan range without spending either budget.
    // Call repeatedly, passing the returned `nextCursor` back, until `done` is true. The
    // cursor is held below the first candidate a call failed to ingest, so an unchanged
    // `nextCursor` with `failed >= 1` means the sweep is blocked on that number (issue
    // #216); pass `cursor = nextCursor + 1` to step over it.
    // Requires GITHUB_TOKEN header for authentication.
    if (request.method === "POST" && url.pathname === "/admin/backfill-issue-index") {
      const authHeader = request.headers.get("GITHUB_TOKEN");
      if (!authHeader || authHeader !== env.GITHUB_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }

      const repo = url.searchParams.get("repo");
      if (!repo) {
        return new Response("missing repo query parameter", { status: 400 });
      }

      const dryRun = url.searchParams.get("dry_run") === "true";

      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? DEFAULT_INDEX_BACKFILL_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_INDEX_BACKFILL_LIMIT) {
        return new Response(`limit must be an integer in 1..${MAX_INDEX_BACKFILL_LIMIT}`, {
          status: 400,
        });
      }

      const rawCursor = url.searchParams.get("cursor");
      const cursor = rawCursor === null ? 0 : Number(rawCursor);
      if (!Number.isInteger(cursor) || cursor < 0) {
        return new Response("cursor must be a non-negative integer", { status: 400 });
      }

      try {
        const summary = await backfillIssueIndex(repo, env, { dryRun, limit, cursor });
        return new Response(JSON.stringify(summary), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    // -- MCP endpoint (OAuth-protected, ctx.props set by OAuthProvider) --
    if (url.pathname.startsWith("/mcp")) {
      const props = readGitHubProps(ctx);
      if (!props?.githubUserId) {
        return new Response("Unauthorized", { status: 401 });
      }

      // Rewrite ctx.props to the McpProps shape the tool handlers expect.
      // Pass the GitHub access token so they can make API calls.
      writeMcpProps(ctx, {
        githubUserId: props.githubUserId,
        githubLogin: props.githubLogin,
        accessToken: props.githubAccessToken,
      });

      // Callable form (not `.fetch`): only this one reads `ctx.props` and
      // republishes it as the per-request auth context.
      return getMcpHandler(env)(request, env, ctx);
    }

    // -- OAuth authorize (redirect to the consent page) --
    if (url.pathname === "/oauth/authorize") {
      return handleAuthorize(request, env, readOAuthHelpers(env));
    }

    // -- OAuth consent (page, then the user's decision; an approval goes to GitHub) --
    if (url.pathname === CONSENT_PATH) {
      return handleConsent(request, env);
    }

    // -- OAuth callback (GitHub redirects back here) --
    if (url.pathname === "/oauth/callback") {
      return handleGitHubCallback(request, env, readOAuthHelpers(env));
    }

    // -- Client ID Metadata Document of the bridge (public, no token required) --
    if (url.pathname === CLIENT_METADATA_PATH && request.method === "GET") {
      return handleClientMetadata(request);
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleScheduled(controller, env, ctx);
  },
};

// OAuthProvider wraps the inner handler, adding OAuth endpoints
// and protecting /mcp route with access token validation.
// Note: OAuthProvider only wraps fetch. We re-export scheduled separately.
const oauthWrapped = createOAuthProvider(innerHandler);

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) =>
    oauthWrapped.fetch(req, env, ctx),
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleScheduled(controller, env, ctx);
  },
};
