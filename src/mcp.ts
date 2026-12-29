/**
 * MCP server factory exposing consolidated retrieval and private feedback tools.
 *
 * Tools:
 *   search — hybrid search + time-ordered activity scan + inline doc
 *                    content fetch + stored-content fetch by vector_id. Single
 *                    entry point for GitHub issue / PR / release / doc /
 *                    commit-diff retrieval.
 *
 * Modes are derived from the parameter set, never selected by a mode enum, and
 * no mode gets a tool of its own (issues #104 / #105 consolidated four tools
 * into this one; a body-fetch tool would be the removed `get_doc_content`
 * returning under a new name). Precedence, top to bottom:
 *
 *   vector_ids present -> fetch mode (stored content for the named rows)
 *   query empty        -> scan mode  (time-ordered metadata)
 *   otherwise          -> search mode (hybrid retrieval)
 *
 * `include_content` is orthogonal to all three: it inlines doc / wiki_doc files
 * read from GitHub, which is a different source and a different bound from
 * fetch mode's D1 read (see `fetch.ts`).
 *
 * Protocol revision 2026-07-28 (stateless core, issue #224). The server is
 * built fresh per HTTP request by `createMcpHandler` in `index.ts` — there is
 * no session or `initialize`; private memory uses the existing IssueStore DO. What
 * `McpAgent` used to provide in two roles is now split: instance resolution
 * from a session ID is gone outright, and user identity comes from the OAuth
 * props of the request being served, read through `getMcpAuthContext()`.
 *
 * The Durable Objects that hold real data (`IssueStore`) are untouched; only
 * the MCP-serving DO left the path, and its classes were deleted by the v3
 * `deleted_classes` migration (issue #230). This module imports nothing from
 * `cloudflare:workers`, which keeps it loadable in the plain node test pool.
 */

import { registerMemoryTools, rememberResult, memoryCall, hashReturnedContent, MEMORY_INSTRUCTIONS, MEMORY_RECORDING_PROTOCOL } from "./memory-api.js";
import { getMcpAuthContext } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { searchInputSchema, searchOutputSchema, CITED_RESULTS_MAX, INCLUDE_CONTENT_MAX_DOCS } from "./search-contract.js";
import { literalQueryHint } from "./literal-query.js";
import type {
  Env,
  IssueRecord,
  ReleaseRecord,
  VectorMetadata,
} from "./types.js";
import type { McpProps } from "./oauth.js";
import {
  queryFts,
  detectUnmatchedFilters,
  toRankMap,
  reciprocalRankFusion,
  type FtsHit,
  type FtsFilter,
} from "./fts.js";
import { rerankCandidates, rerankWasApplied, RERANK_MAX_CANDIDATES } from "./rerank.js";
import { queryNeighbors, queryCitedItems, getDocsByVectorIds, graphSeeds, issueSlug, type CitedItem, type GraphNeighbor } from "./graph.js";
import { encodeRepoPath } from "./github-path.js";
import { decodeScanCursor, runScan, type ScanResult } from "./scan.js";
import {
  fetchStoredContent,
  FETCH_CONTENT_MAX_CHARS,
  FETCH_MAX_VECTOR_IDS,
} from "./fetch.js";
import { entityFields, entityKey, groupByEntity } from "./aggregate.js";
import { windowBound } from "./window-bound.js";
import { pathPrefixRange, validateDocPathPrefix } from "./path-prefix.js";
import { queryMatchedFts, resolveMatchedContexts, unavailableCoverage, type MatchedSearch, type ContextOutcome } from './matched-context.js';

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "github-rag-mcp/0.1.0";

/** Get a stub to the global IssueStore DO */
function getStore(env: Env): DurableObjectStub {
  const id = env.ISSUE_STORE.idFromName("global");
  return env.ISSUE_STORE.get(id);
}

/**
 * The authenticated user's GitHub access token for the request being served.
 *
 * The props are the ones `index.ts` wrote onto `ctx` before handing the
 * request to the MCP handler; the handler republishes them per request through
 * an AsyncLocalStorage store, which is what `getMcpAuthContext()` reads. There
 * is no instance field to hold them any more — the server object itself lives
 * only for the duration of one request.
 */
function getGitHubToken(): string {
  const props = getMcpAuthContext()?.props as McpProps | undefined;
  const token = props?.accessToken;
  if (!token) {
    throw new Error("No GitHub access token available");
  }
  return token;
}

/** Build GitHub API request headers using the authenticated user's token */
function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
}

/**
 * Upper bound on how many top-ranked doc rows get their raw content inlined
 * when include_content=true. Separate (and smaller) from top_k to keep
 * GitHub contents API fan-out bounded even when the caller requests a large
 * top_k for generic scanning. Callers that need more should page via
 * additional queries rather than lifting this cap.
 */


/**
 * Per-candidate payload assembled after fusion: the dense metadata, the sparse
 * FTS row, and each ranker's raw score. Either side may be missing — a hit can
 * come from one ranker only.
 */
interface RowPayload {
  meta: VectorMetadata | undefined;
  ftsRow: FtsHit | undefined;
  denseScore: number | undefined;
  sparseScore: number | undefined;
}

/**
 * A candidate's fields resolved from whichever side saw it. Single resolution
 * site for the three consumers that need them: the entity key (aggregation),
 * the result item, and the `same_entity.others` references.
 */
interface ResolvedRow {
  repo: string;
  number: number;
  type: string;
  state: string;
  labelsCsv: string;
  milestone: string;
  assigneesCsv: string;
  updatedAt: string;
  tagName: string;
  docPath: string;
  wikiPath: string;
  wikiExtension: string;
  commitSha: string;
  filePath: string;
  fileStatus: string;
  commitDate: string;
  commitAuthor: string;
  author: string;
  commentId: number;
  reviewId: number;
  line: number;
}

/**
 * Resolve one candidate's fields. Dense metadata wins when present (it carries
 * the dedicated fields), the FTS row fills the gaps for sparse-only hits.
 */
function resolveRow(p: RowPayload | undefined): ResolvedRow {
  const meta = p?.meta;
  const ftsRow = p?.ftsRow;
  const type = meta?.type ?? (ftsRow?.type as VectorMetadata["type"] | undefined) ?? "";
  return {
    repo: meta?.repo ?? ftsRow?.repo ?? "",
    number: meta?.number ?? ftsRow?.number ?? 0,
    type,
    state: meta?.state ?? ftsRow?.state ?? "",
    labelsCsv: meta?.labels ?? ftsRow?.labels ?? "",
    milestone: meta?.milestone ?? ftsRow?.milestone ?? "",
    assigneesCsv: meta?.assignees ?? ftsRow?.assignees ?? "",
    updatedAt: meta?.updated_at ?? ftsRow?.updatedAt ?? "",
    tagName: meta?.tag_name ?? ftsRow?.tagName ?? "",
    docPath: meta?.doc_path ?? ftsRow?.docPath ?? "",
    // wiki_doc rows reuse the FTS5 `doc_path` column for the page slug — the
    // schema-level field is unified across "where did this come from",
    // distinguished by the row's `type`. Vectorize metadata carries the
    // dedicated `wiki_path` / `wiki_extension` fields so we prefer them when
    // present and fall back to the FTS row when the dense hit lost.
    wikiPath: meta?.wiki_path ?? (type === "wiki_doc" ? ftsRow?.docPath ?? "" : ""),
    wikiExtension: meta?.wiki_extension ?? "",
    commitSha: meta?.commit_sha ?? ftsRow?.commitSha ?? "",
    filePath: meta?.file_path ?? ftsRow?.filePath ?? "",
    fileStatus: meta?.file_status ?? ftsRow?.fileStatus ?? "",
    commitDate: meta?.commit_date ?? ftsRow?.commitDate ?? "",
    commitAuthor: meta?.commit_author ?? ftsRow?.commitAuthor ?? "",
    author: meta?.author ?? "",
    commentId: meta?.comment_id ?? ftsRow?.commentId ?? 0,
    reviewId: meta?.review_id ?? ftsRow?.reviewId ?? 0,
    line: meta?.line ?? 0,
  };
}

/** Canonical GitHub URL for a resolved row, by type. */
function buildResultUrl(r: ResolvedRow): string {
  if (r.type === "release" && r.tagName) {
    return `https://github.com/${r.repo}/releases/tag/${encodeRepoPath(r.tagName)}`;
  }
  if (r.type === "doc" && r.docPath) {
    return `https://github.com/${r.repo}/blob/HEAD/${encodeRepoPath(r.docPath)}`;
  }
  if (r.type === "wiki_doc" && r.wikiPath) {
    return `https://github.com/${r.repo}/wiki/${encodeURIComponent(r.wikiPath)}`;
  }
  if (r.type === "diff" && r.commitSha) {
    return `https://github.com/${r.repo}/commit/${r.commitSha}`;
  }
  if (r.type === "issue_comment" && r.commentId) {
    return `https://github.com/${r.repo}/issues/${r.number}#issuecomment-${r.commentId}`;
  }
  if (r.type === "pr_review" && r.reviewId) {
    return `https://github.com/${r.repo}/pull/${r.number}#pullrequestreview-${r.reviewId}`;
  }
  if (r.type === "pr_review_comment" && r.commentId) {
    return `https://github.com/${r.repo}/pull/${r.number}#discussion_r${r.commentId}`;
  }
  return `https://github.com/${r.repo}/issues/${r.number}`;
}

/** Whether a row type is an issue / PR itself, not a comment or review on one. */
function isIssueOrPull(type: string): boolean {
  return type === "issue" || type === "pull_request";
}

/** Stored title of an issue / PR, or null when the store has none. Best-effort. */
async function storedIssueTitle(
  store: DurableObjectStub,
  repo: string,
  number: number,
): Promise<string | null> {
  try {
    const res = await store.fetch(
      new Request(
        `http://store/issue?repo=${encodeURIComponent(repo)}&number=${number}`,
      ),
    );
    if (!res.ok) return null;
    return ((await res.json()) as IssueRecord).title || null;
  } catch {
    return null;
  }
}

/**
 * Name of the seed a graph candidate was reached from: `owner/repo#n` for an
 * issue / PR, the page slug for a wiki page, the vector ID when the payload holds
 * neither.
 */
function graphSourceName(p: RowPayload | undefined, vid: string): string {
  const r = resolveRow(p);
  if (isIssueOrPull(r.type) && r.repo && r.number) return issueSlug(r.repo, r.number);
  return p?.meta?.wiki_path ?? p?.ftsRow?.docPath ?? vid;
}

/**
 * One relationship-axis candidate (issue #234).
 *
 * A separate type from `ResultItem` on purpose. The graph axis carries no
 * relevance score — `doc_edges` has no weight and traversal orders by hop
 * only — so the score fields are ABSENT here rather than zero-filled. A
 * `score: 0` row placed in `results` was indistinguishable from a candidate
 * the rankers scored at zero; the axis split is what removes that ambiguity.
 *
 * Fields the keyword axis fills but this one cannot are dropped for the same
 * reason (`labels` / `assignees` were always empty arrays, `score` /
 * `dense_score` / `sparse_score` / `dense_rank` / `sparse_rank` /
 * `rerank_score` always null or zero). What remains is identity, origin
 * (`graph_from`), and intra-axis distance (`graph_hop`).
 */
export type GraphItem = {
  number: number;
  title: string;
  type: string;
  url: string;
  updated_at: string;
  repo: string;
  wiki_path?: string;
  doc_path?: string;
  content?: string;
  content_source?: string;
  graph_hop: number;
  graph_from: string;
  graph_path?: import("./memory.js").SavedEdge[];
  learned_strength?: number;
};

/**
 * Assemble one relationship-axis item from a traversal neighbor and its
 * enriched `search_docs` row.
 *
 * `fromSlug` is the human-readable form of `neighbor.fromVectorId` (the seed
 * this candidate was reached from) resolved by the caller, which is the side
 * holding the fused payload map.
 *
 * An issue / PR carries no path and no title in `search_docs`: its `title` is
 * `owner/repo#n` here, and the caller replaces it with the stored title.
 */
export function buildGraphItem(
  neighbor: GraphNeighbor,
  row: Record<string, unknown>,
  fromSlug: string,
  includeContent: boolean,
): GraphItem {
  const repo = String(row.repo ?? "");
  const type = String(row.type ?? "");
  const path = String(row.doc_path ?? "");
  const number = Number(row.number ?? 0);
  const isItem = isIssueOrPull(type) && repo !== "" && number > 0;
  const url =
    type === "wiki_doc" && repo && path
      ? `https://github.com/${repo}/wiki/${encodeURIComponent(path)}`
      : type === "doc" && repo && path
        ? `https://github.com/${repo}/blob/HEAD/${encodeRepoPath(path)}`
        : isItem
          ? `https://github.com/${repo}/issues/${number}`
          : "";
  const item: GraphItem = {
    number,
    title: isItem ? issueSlug(repo, number) : path || neighbor.vectorId,
    type,
    url,
    updated_at: String(row.updated_at ?? ""),
    repo,
    graph_hop: neighbor.hop,
    graph_from: fromSlug,
    graph_path: neighbor.path ?? [],
  };
  if (type === "wiki_doc") item.wiki_path = path;
  if (type === "doc") item.doc_path = path;
  if (includeContent && typeof row.content === "string") {
    item.content = row.content;
    item.content_source = "index";
  }
  return item;
}

/**
 * Build the MCP server for one request.
 *
 * Called by `createMcpHandler` once per HTTP request. `env` is captured from
 * the Worker fetch closure; the per-user identity is NOT captured here — it is
 * read at call time from `getMcpAuthContext()`, so one captured `env` serves
 * every user.
 */
export function createRagMcpServer(env: Env): McpServer {
  const server = new McpServer({
    name: "github-rag-mcp",
    version: "0.1.0",
  }, { instructions: MEMORY_INSTRUCTIONS });
  registerMemoryTools(server, env);

  // ── search ──────────────────────────────────────────
  server.registerTool(
    "search",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description:
        MEMORY_RECORDING_PROTOCOL + "\n" + "Unified search across GitHub issues, PRs, releases, repository documentation, GitHub Wiki pages, " +
        "commit diffs, issue/PR top-level comments, PR reviews, and PR inline review comments. " +
        "Four modes, all derived from the parameter set:\n" +
        "  1. Hybrid semantic search (default): dense BGE-M3 over Vectorize + sparse BM25 over D1 FTS5, " +
        "fused via Reciprocal Rank Fusion (RRF, k=60), then re-scored with a cross-encoder " +
        "(@cf/baai/bge-reranker-base; set rerank: false to skip).\n" +
        "  2. Time-ordered activity scan: pass an empty (or omitted) query with sort=\"updated_desc\" or \"created_desc\"; " +
        "optionally narrow via since / until to list recent activity across every type. " +
        "With updated_desc, a response with truncated: true carries next_cursor: repeat the same call with cursor set to it, " +
        "until next_cursor is null, to read the rest of the window. A page may hold fewer than top_k entities, or none, and still carry " +
        "next_cursor, and an entity may appear again on a later page. incomplete: true means a source could not be read: next_cursor is null, " +
        "so repeat that same call instead of ending there. created_desc cannot be walked: next_cursor is null.\n" +
        "  3. Doc content fetch: pass include_content: true to inline the raw file content of top doc and wiki_doc results " +
        "(docs via GitHub Contents API, wiki_docs via raw.githubusercontent.com/wiki; capped at the first few rows of each).\n" +
        "  4. Stored-content fetch: pass vector_ids (the vector_id values carried by earlier search-mode results) to read back the " +
        "body text the index holds for those exact rows — the way to read an issue / PR / comment / review / release / " +
        "diff body without a second round trip to GitHub. Served from D1, so it makes no GitHub API call; what it " +
        "returns is the indexed copy of the body, truncated at " +
        `${FETCH_CONTENT_MAX_CHARS} characters, not the live source.\n` +
        "Optional metadata filters (repo, path_prefix, state, labels, milestone, assignee, type) apply across modes 1-3 " +
        "(mode 4 names its rows, so nothing is filtered there); " +
        "repo takes the full slug (owner/repo) and matches exactly, so a bare repository name selects nothing. " +
        "In search and scan modes the response carries filters_unmatched: any filter listed there matched no row in the " +
        "mode's source population; [] means no mismatch was confirmed, including when a probe fails. " +
        "Scan probes repo only, across all structured source tables without time or other filters. " +
        "Use type: \"doc\" for repository docs (files in /docs/ etc.) and type: \"wiki_doc\" for GitHub Wiki pages — " +
        "both surfaces co-exist and a same-name page in both is returned as two separate hits. " +
        "Use type: \"diff\" to retrieve judgment history preserved in commit diffs — including changes to deleted files " +
        "and non-.md files that are not present in the live document index. " +
        "Use type: \"issue_comment\" / \"pr_review\" / \"pr_review_comment\" to retrieve comment-level judgment history " +
        "(Master's feedback, AI responses, self-review now/later/accepted classifications).\n" +
        "To find an exact string (#N, a number, a SHA fragment, an identifier), pass fusion: \"sparse_only\" — default rrf also " +
        "ranks dense-side neighbours that do not contain it; when fusion is omitted and the query is one literal token, " +
        "a search-mode response carries hint suggesting that retry.\n" +
        "Results are aggregated per underlying entity: a file's doc row and its commit diffs are one result, " +
        "an issue or PR and its comments / reviews are one result. top_k therefore counts distinct entities, " +
        "and a result that absorbed others carries same_entity { count, others[] } with links to them. " +
        "Among diff and doc rows only, when those rows hold more than one distinct updated_at, each such row (representative or others entry) carries recency: " +
        "\"superseded\" = a newer diff/doc row of the same entity is in the pool, \"latest\" = the newest such row in the pool. Issues, PRs, comments and reviews never carry recency. " +
        "Absent recency is not a claim of being latest, and recency never affects ranking or scores.\n" +
        "In search mode every row of results — and every same_entity.others entry — carries vector_id, the handle mode 4 takes; " +
        "rows of a stored-content fetch carry it too, and activity-scan rows carry none. " +
        "It is a handle for reaching a row you just found, not a durable identifier: the id scheme has been " +
        "migrated before and may be again, so do not store one for later use.\n" +
        "Two retrieval axes are reported separately, never fused into one ranking. results is the keyword axis " +
        "(dense + sparse, scored and ranked; count counts these). graph_results is the relationship axis, " +
        "present only with graph_expand: true — candidates reached through the relationship graph " +
        "(wiki Decision-Structure mentions and issue / PR \"## Related Issues\" lines), " +
        "ordered by graph_hop ascending and carrying no score (the graph has no relevance value to report; " +
        "absence of a score is not a score of zero). Triage: appearing on BOTH axes is the strongest signal — " +
        "two independent paths agreed. Keyword axis only = the words matched. Relationship axis only = the " +
        "vocabulary did not match but the entry is structurally adjacent to what did.\n" +
        "cited_results (search mode, except fusion: \"sparse_only\") lists up to 5 issues / PRs that the 5 best-ranked issues / PRs cite " +
        "in their bodies and that are not in results; cited_by names the citing ones, which top_k may have cut from results. It carries no score and no source_id.",
      inputSchema: searchInputSchema,
      outputSchema: searchOutputSchema,
    },
    async (args) => {
      const result = await (async ({
      query,
      repo,
      path_prefix,
      state,
      labels,
      milestone,
      assignee,
      type,
      top_k,
      fusion,
      rerank,
      doc_context,
      sort,
      since,
      until,
      cursor,
      include_content,
      vector_ids,
      graph_expand,
      graph_hops,
      use_memory,
    }) => {
      // Omitted fusion resolves to rrf everywhere below; only the literal-query
      // hint reads whether it was named (issue #251).
      const fusionExplicit = fusion !== undefined;
      const memoryRequest = { query, repo, path_prefix, state, labels, milestone, assignee, type, top_k, fusion: fusion ?? "rrf", rerank, ...(doc_context === 'matched' ? { doc_context } : {}), sort, since, until, ...(cursor !== undefined ? { cursor } : {}), include_content, vector_ids, graph_expand, graph_hops, use_memory };
      const remember = (payload: unknown) => rememberResult(env, payload, memoryRequest);
      const matched = doc_context === 'matched';
      if (matched && (!(query ?? '').trim() || vector_ids !== undefined || (type !== 'doc' && type !== 'wiki_doc'))) {
        return { content: [{ type: 'text' as const, text: 'doc_context=matched requires a nonempty query, type=doc or wiki_doc, and no vector_ids' }], isError: true };
      }

      // A cursor names a place in one scan's order. Anywhere else it would be
      // ignored without a word, and the caller would take the answer for a page.
      const scanCursor = cursor === undefined ? undefined : decodeScanCursor(cursor);
      if (cursor !== undefined) {
        const cursorError =
          (query ?? "").trim() || (vector_ids ?? []).length > 0 ? "cursor cannot be combined with query or vector_ids"
          : sort === "created_desc" ? "cursor cannot be used with sort=created_desc"
          : scanCursor === null ? "cursor is not a next_cursor value of a scan response"
          : undefined;
        if (cursorError) {
          return { content: [{ type: "text" as const, text: cursorError }], isError: true };
        }
      }

      // ── Fetch mode (vector_ids): stored content for named rows ───
      // First branch on purpose: a fetch call carries no query, so leaving it
      // below the empty-query test would route it into scan mode. The rows are
      // named, not selected, which is why no filter applies here.
      const fetchIds = vector_ids ?? [];
      if (fetchIds.length > 0) {
        try {
          const payload = await fetchStoredContent(env.DB_FTS, fetchIds);
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(await remember(payload), null, 2) },
            ],
          };
        } catch (err) {
          // Reported as an error rather than as an all-missing response: an
          // empty `results` with every id in `not_found` would assert the rows
          // do not exist, which a failed read gives no ground to claim.
          console.error("search: stored-content fetch failed:");
          return {
            content: [
              {
                type: "text" as const,
                text: "Failed to read stored content from the index",
              },
            ],
            isError: true,
          };
        }
      }

      const pathPrefixError = validateDocPathPrefix(path_prefix, type);
      if (pathPrefixError) {
        return {
          content: [{ type: "text" as const, text: pathPrefixError }],
          isError: true,
        };
      }

      const requestedTopK = top_k ?? 10;
      const fusionMode = fusion ?? "rrf";
      const rerankEnabled = rerank ?? true;
      const trimmedQuery = (query ?? "").trim();
      const graphExpand = graph_expand ?? false;
      const graphHops = graph_hops ?? 1;
      const isScanMode = trimmedQuery.length === 0;
      const effectiveSort =
        sort ?? (isScanMode ? "updated_desc" : "relevance");
      const includeContent = include_content ?? false;

      // ── Scan mode (empty query): pull time-ordered metadata ─────
      // Aggregated in `scan.ts`; both window bounds are pushed down to the
      // store so the per-endpoint row cap applies inside [since, until).
      if (isScanMode) {
        const scan = await runScan(getStore(env), {
          repo,
          pathPrefix: path_prefix,
          state,
          labels,
          milestone,
          assignee,
          type,
          topK: requestedTopK,
          sort: effectiveSort,
          since,
          until,
          cursor: scanCursor ?? undefined,
        });

        // Optional doc content inlining (scan mode).
        type ScanResultRow = ScanResult & { content?: string };
        const items: ScanResultRow[] = scan.rows;
        if (includeContent) {
          await inlineDocContent(items, repo);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                await remember({
                  count: items.length,
                  mode: "scan",
                  sort: effectiveSort,
                  since: scan.since,
                  until: scan.until,
                  truncated: scan.truncated,
                  next_cursor: scan.nextCursor,
                  ...(scan.incomplete ? { incomplete: true } : {}),
                  filters_unmatched: scan.filtersUnmatched,
                  results: items,
                  memory_incomplete: scan.incomplete,
                }),
                null,
                2,
              ),
            },
          ],
        };
      }

      // ── Search mode (non-empty query): existing hybrid pipeline ─
      // Overfetch on both sides (issue #91 default: top_k × 5, capped at 50).
      // RERANK_MAX_CANDIDATES is the AI-side upper bound; we mirror it here
      // so dense and sparse fetch enough rows to feed the reranker.
      //
      // The overfetch used to be conditional (label / assignee post-filter,
      // time window, or reranker enabled). Entity aggregation (#189) removes
      // that condition: every search-mode query now collapses several rows of
      // one referent into a single result, so the candidate pool must exceed
      // top_k on every path — including `rerank: false` — or the caller gets
      // fewer than the top_k it asked for.
      const internalTopK = Math.min(requestedTopK * 5, RERANK_MAX_CANDIDATES);

      // ── Dense path: Vectorize embedding query ────────────────
      const densePromise: Promise<{
        hits: Array<{
          vectorId: string;
          score: number;
          meta: VectorMetadata | undefined;
        }>;
        error?: string;
      }> =
        fusionMode === "sparse_only"
          ? Promise.resolve({ hits: [] })
          : (async () => {
              const aiResult = await env.AI.run("@cf/baai/bge-m3", {
                text: [trimmedQuery],
              });
              const vectors = (aiResult as { data: Array<number[]> }).data;
              if (!vectors || vectors.length === 0) {
                return { hits: [], error: "embedding_failed" };
              }
              const embedding = vectors[0];

              const filter: VectorizeVectorMetadataFilter = {};
              if (repo) filter["repo"] = { $eq: repo };
              if (state && state !== "all") filter["state"] = { $eq: state };
              if (type && type !== "all") filter["type"] = { $eq: type };
              if (milestone) filter["milestone"] = { $eq: milestone };
              if (path_prefix) {
                const { lower, upper } = pathPrefixRange(path_prefix);
                filter["doc_path"] = { $gte: lower, $lt: upper };
              }

              const vectorizeFilter: VectorizeVectorMetadataFilter | undefined =
                Object.keys(filter).length > 0 ? filter : undefined;

              const results = await env.VECTORIZE.query(embedding, {
                topK: internalTopK,
                filter: vectorizeFilter,
                returnMetadata: "all",
              });

              return {
                hits: results.matches.map((m) => ({
                  vectorId: m.id,
                  score: m.score,
                  meta: m.metadata as unknown as VectorMetadata | undefined,
                })),
              };
            })();

      // Both time filters below, and the response, use these bounds rather than
      // the caller's text (issue #387).
      const windowSince = since === undefined ? undefined : windowBound(since);
      const windowUntil = until === undefined ? undefined : windowBound(until);

      // ── Sparse path: D1 FTS5 BM25 query ──────────────────────
      let retrievalIncomplete = false;
      let matchedSearch: MatchedSearch | undefined;
      const sparsePromise: Promise<FtsHit[]> =
        fusionMode === "dense_only" && !matched
          ? Promise.resolve([])
          : (async () => {
              const ftsFilter: FtsFilter = {};
              if (repo) ftsFilter.repo = repo;
              if (state && state !== "all") {
                ftsFilter.state = state as FtsFilter["state"];
              }
              if (type && type !== "all") {
                ftsFilter.type = type as FtsFilter["type"];
              }
              if (milestone) ftsFilter.milestone = milestone;
              if (path_prefix) ftsFilter.pathPrefix = path_prefix;
              if (matched) Object.assign(ftsFilter, { labels, assignee, since: windowSince, until: windowUntil });
              try {
                if (matched) {
                  matchedSearch = await queryMatchedFts(env.DB_FTS, trimmedQuery, internalTopK, ftsFilter, fusionMode === 'dense_only');
                  return matchedSearch.hits;
                }
                return await queryFts(env.DB_FTS, trimmedQuery, internalTopK, ftsFilter);
              } catch (err) {
                retrievalIncomplete = true;
                console.error("search: D1 FTS5 query failed:");
                return [];
              }
            })();

      const [denseResult, sparseHits] = await Promise.all([
        densePromise,
        sparsePromise,
      ]);

      if (denseResult.error === "embedding_failed" && fusionMode !== "sparse_only") {
        return {
          content: [
            { type: "text" as const, text: "Failed to generate embedding for query" },
          ],
          isError: true,
        };
      }

      // ── Filter-match observability (issue #219) ──────────────
      // `repo` filters on both sides by exact match on the full slug —
      // Vectorize metadata `$eq` on the dense side, `d.repo = ?` on the sparse
      // side — so a bare repository name empties BOTH candidate sets at once.
      // The combined count is therefore the right probe condition; the check
      // itself (and why it never asserts on a failed probe) lives in
      // `detectUnmatchedFilters`.
      //
      // Deliberately observability only: the short slug is NOT resolved to a
      // full one. Doing that needs an ambiguity design for a prefix matching
      // several repositories, which is a heavier change (issue #219 non-scope).
      const filtersUnmatched = await detectUnmatchedFilters(
        env.DB_FTS,
        { repo, pathPrefix: path_prefix },
        denseResult.hits.length + sparseHits.length,
      );

      // ── Fusion: build rank maps and combine via RRF ──────────
      // Both hit arrays are already ordered best-first by their respective ranker.
      // For dense_only / sparse_only, RRF degenerates to a single-ranker sort,
      // which preserves the original ordering without additional logic.
      const denseRanks = toRankMap(
        denseResult.hits.map((h) => ({ vectorId: h.vectorId })),
      );
      const sparseRanks = toRankMap(
        sparseHits.map((h) => ({ vectorId: h.vectorId })),
      );

      const rankers = new Map<string, Map<string, number>>();
      if (fusionMode !== "sparse_only") rankers.set("dense", denseRanks);
      if (fusionMode !== "dense_only") rankers.set("sparse", sparseRanks);

      const fused = reciprocalRankFusion({ rankers });

      // Build a vector_id → payload lookup combining dense metadata and sparse rows.
      // Dense metadata wins when both sides see a vector; sparse hits fill in the gaps
      // (e.g., when BM25 surfaces a row that dense missed entirely).
      const payload = new Map<string, RowPayload>();
      for (const h of denseResult.hits) {
        payload.set(h.vectorId, {
          meta: h.meta,
          ftsRow: undefined,
          denseScore: h.score,
          sparseScore: undefined,
        });
      }
      for (const h of sparseHits) {
        const existing = payload.get(h.vectorId);
        if (existing) {
          existing.ftsRow = h;
          existing.sparseScore = h.score;
        } else {
          payload.set(h.vectorId, {
            meta: undefined,
            ftsRow: h,
            denseScore: undefined,
            sparseScore: h.score,
          });
        }
      }

      // ── Post-filter: labels (AND), assignee, and time window ─
      // Applied after fusion on the combined view so both dense-only and sparse-only
      // hits are filtered consistently. Prefers dense metadata when available
      // (has expanded label_0..3 / assignee_0..1 slots), falls back to sparse row
      // (comma-separated labels / assignees) otherwise.
      const resolveLabels = (vectorId: string): Set<string> => {
        const p = payload.get(vectorId);
        if (!p) return new Set();
        const out = new Set<string>();
        if (p.meta) {
          for (const l of [p.meta.label_0, p.meta.label_1, p.meta.label_2, p.meta.label_3]) {
            if (l) out.add(l);
          }
          if (p.meta.labels) {
            for (const l of p.meta.labels.split(",")) {
              const t = l.trim();
              if (t) out.add(t);
            }
          }
        }
        if (p.ftsRow?.labels) {
          for (const l of p.ftsRow.labels.split(",")) {
            const t = l.trim();
            if (t) out.add(t);
          }
        }
        return out;
      };

      const resolveAssignees = (vectorId: string): Set<string> => {
        const p = payload.get(vectorId);
        if (!p) return new Set();
        const out = new Set<string>();
        if (p.meta) {
          if (p.meta.assignee_0) out.add(p.meta.assignee_0);
          if (p.meta.assignee_1) out.add(p.meta.assignee_1);
          if (p.meta.assignees) {
            for (const a of p.meta.assignees.split(",")) {
              const t = a.trim();
              if (t) out.add(t);
            }
          }
        }
        if (p.ftsRow?.assignees) {
          for (const a of p.ftsRow.assignees.split(",")) {
            const t = a.trim();
            if (t) out.add(t);
          }
        }
        return out;
      };

      const resolveUpdatedAt = (vectorId: string): string => {
        const p = payload.get(vectorId);
        return p?.meta?.updated_at ?? p?.ftsRow?.updatedAt ?? "";
      };

      let filtered = fused;
      if (labels && labels.length > 0) {
        filtered = filtered.filter((f) => {
          const all = resolveLabels(f.vectorId);
          return labels.every((l) => all.has(l));
        });
      }
      if (assignee) {
        filtered = filtered.filter((f) => {
          const all = resolveAssignees(f.vectorId);
          return all.has(assignee);
        });
      }
      if (windowSince) {
        filtered = filtered.filter((f) => resolveUpdatedAt(f.vectorId) >= windowSince);
      }
      if (windowUntil) {
        filtered = filtered.filter((f) => resolveUpdatedAt(f.vectorId) < windowUntil);
      }

      // ── Reranker (3rd tier): cross-encoder re-scoring ────────
      // Only invoked when:
      //   - rerank is enabled (default true),
      //   - sort is "relevance" (time-sorted callers do not need ranker score),
      //   - more than one candidate survived post-filter (single-element
      //     reranking would not change order).
      // Content supply: sparse FtsRow carries content inline. Dense-only
      // candidates (no sparse hit) have no FtsRow, so we backfill their
      // content from D1 `search_docs` in ONE batched
      // `vector_id IN (...)` query. Without this backfill every candidate
      // reaches the reranker with an empty string, `rerankCandidates` drops
      // them all, and the cross-encoder never runs (issue #172).
      // The reranker re-orders `filtered` in place. On error or unexpected
      // shape it returns null, in which case we keep the post-filter order.
      const rerankScores = new Map<string, number>();
      let rerankApplied = false;
      const matchedBase = new Map<string, string>();
      let matchedOutcomes = new Map<string, ContextOutcome>();
      if (matched) {
        filtered = [...filtered].sort((a,b)=>b.fusedScore-a.fusedScore || (a.vectorId<b.vectorId?-1:a.vectorId>b.vectorId?1:0));
        const missing = filtered.filter(f => !(payload.get(f.vectorId)?.ftsRow?.content ?? '').trim()).map(f => f.vectorId);
        try {
          for (const [id, row] of await getDocsByVectorIds(env.DB_FTS, missing)) matchedBase.set(id, String(row.content ?? ''));
        } catch { /* Preserve candidates when base content is unavailable. */ }
        for (const f of filtered) {
          const content=payload.get(f.vectorId)?.ftsRow?.content ?? '';
          if(content.trim()) matchedBase.set(f.vectorId,content);
        }
        const eligible=filtered.filter(f => (matchedBase.get(f.vectorId) ?? '').trim()).slice(0,RERANK_MAX_CANDIDATES);
        matchedOutcomes=await resolveMatchedContexts(env.DB_FTS, eligible.map(f=>f.vectorId), matchedSearch?.sources ?? new Map(),
          !matchedSearch || matchedSearch.coverage.status === 'unavailable');
        for(const f of filtered) if(!matchedOutcomes.has(f.vectorId)) matchedOutcomes.set(f.vectorId,
          {matched_context_fallback:(matchedBase.get(f.vectorId) ?? '').trim() ? 'candidate_limit' : 'missing_base_content'});
      }
      if (
        rerankEnabled &&
        effectiveSort === "relevance" &&
        filtered.length > 1
      ) {
        // Backfill content for candidates with no usable sparse content.
        // Bounded by `filtered.length` (already capped by the overfetch
        // budget) and issued as a single batched D1 query — never a
        // per-candidate fan-out. The emptiness test is `trim()`-based to match
        // the filter `rerankCandidates` applies, so a whitespace-only FTS row
        // is treated as missing here rather than silently dropped there.
        const missingContentIds = filtered
          .filter((f) => !matched && (payload.get(f.vectorId)?.ftsRow?.content ?? "").trim() === "")
          .map((f) => f.vectorId);
        let backfilled: Map<string, string> = new Map();
        if (missingContentIds.length > 0) {
          try {
            const rows = await getDocsByVectorIds(env.DB_FTS, missingContentIds);
            backfilled = new Map(
              [...rows].map(([vid, row]) => [vid, String(row.content ?? "")]),
            );
          } catch (err) {
            // Backfill is best-effort: a D1 failure must not take the search
            // down. We fall through with whatever content we already have.
            console.error("search: rerank content backfill failed:");
          }
        }

        const rerankInput = filtered.map((f) => {
          const sparseContent = payload.get(f.vectorId)?.ftsRow?.content ?? "";
          // Prefer sparse content, fall back to the D1 backfill for
          // dense-only hits (and for whitespace-only sparse rows).
          const content =
            sparseContent.trim() !== "" ? sparseContent : backfilled.get(f.vectorId) ?? "";
          const row = resolveRow(payload.get(f.vectorId));
          return { id: f.vectorId, type: row.type, filePath: row.filePath, content: matched ? matchedOutcomes.get(f.vectorId)?.matched_context?.text ?? matchedBase.get(f.vectorId) ?? '' : content };
        });

        const reranked = await rerankCandidates(
          env,
          trimmedQuery,
          rerankInput,
          // Ask the reranker to return all rows so we can attach scores even
          // to candidates that drop below requestedTopK; we trim ourselves.
          rerankInput.length,
        );

        // `reranked` is null on reranker error / malformed response, and an
        // empty array when fewer than two candidates had content (nothing to
        // compare). Both mean "fusion order stands"; only a non-empty result
        // set counts as applied, so `rerank_applied: true` always implies at
        // least one non-null `rerank_score` in the response (issue #172).
        if (rerankWasApplied(reranked)) {
          for (const r of reranked) {
            rerankScores.set(r.id, r.score);
          }
          // Re-order `filtered` by reranker score descending. Candidates
          // missing from the reranker response (defensive: model may drop
          // rows) are appended in their original relative order.
          const rerankedIds = new Set(reranked.map((r) => r.id));
          const byId = new Map(filtered.map((f) => [f.vectorId, f]));
          const reorderedHits: typeof filtered = [];
          for (const r of reranked) {
            const hit = byId.get(r.id);
            if (hit) reorderedHits.push(hit);
          }
          for (const f of filtered) {
            if (!rerankedIds.has(f.vectorId)) reorderedHits.push(f);
          }
          filtered = reorderedHits;
          rerankApplied = true;
        }
      }

      // ── Time sort (override ranker order) ─────────────────────
      // When the caller asked for time-ordered output even on a semantic
      // query, re-sort `filtered` by the requested timestamp column.
      // Rows missing the column fall to the tail (empty string sorts low
      // under localeCompare-desc semantics).
      if (effectiveSort === "updated_desc" || effectiveSort === "created_desc") {
        const resolveTimeKey = (vectorId: string): string => {
          const p = payload.get(vectorId);
          if (effectiveSort === "updated_desc") {
            return p?.meta?.updated_at ?? p?.ftsRow?.updatedAt ?? "";
          }
          // created_desc: VectorMetadata has no created_at; FTS hit has no
          // createdAt either, so both collapse to updated_at as the best
          // available proxy. Documented in the schema description.
          return p?.meta?.updated_at ?? p?.ftsRow?.updatedAt ?? "";
        };
        filtered = [...filtered].sort((a, b) => {
          const av = resolveTimeKey(a.vectorId);
          const bv = resolveTimeKey(b.vectorId);
          return bv.localeCompare(av);
        });
      }

      // ── Entity aggregation (issue #189) ──────────────────────
      // Several rows can point at one referent: a file is a `doc` row plus a
      // `diff` row per commit, an issue or PR is its own row plus its
      // comments / reviews. They crowd out independent results in the same
      // top_k pool. Collapse them here — after every reordering stage, before
      // the trim — so `top_k` counts referents and the representative is
      // whichever row the final order ranked highest (see aggregate.ts for
      // why the newest version is deliberately NOT pinned).
      const groups = groupByEntity(filtered, (f) => {
        const r = resolveRow(payload.get(f.vectorId));
        return entityKey({
          vectorId: f.vectorId,
          repo: r.repo,
          type: r.type,
          number: r.number,
          docPath: r.docPath,
          filePath: r.filePath,
        });
      });

      // vector_id of a representative → the rows folded into it, in rank order.
      const collapsedInto = new Map<string, typeof filtered>();
      for (const g of groups.slice(0, requestedTopK)) {
        if (g.others.length > 0) {
          collapsedInto.set(g.representative.vectorId, g.others);
        }
      }

      // Trim to requested top-K after fusion + post-filter (+ rerank / time
      // sort / entity aggregation).
      filtered = groups.slice(0, requestedTopK).map((g) => g.representative);

      // ── Format results ───────────────────────────────────────
      type ResultItem = {
        /**
         * The row's index key, and the handle `vector_ids` takes to read this
         * row's stored body back (fetch mode). Deliberately NOT promised as a
         * durable identifier: this repository has already migrated its id
         * scheme once (`pipeline/legacy-vector-id.ts`), so the field is a
         * handle for the result set it arrived in, not a citation to store.
         */
        vector_id: string;
        number: number;
        title: string;
        state: string;
        type: string;
        labels: string[];
        milestone: string;
        assignees: string[];
        score: number;
        dense_score: number | null;
        sparse_score: number | null;
        dense_rank: number | null;
        sparse_rank: number | null;
        rerank_score: number | null;
        url: string;
        updated_at: string;
        repo: string;
        tag_name?: string;
        doc_path?: string;
        wiki_path?: string;
        wiki_extension?: string;
        commit_sha?: string;
        file_path?: string;
        file_status?: string;
        commit_date?: string;
        commit_author?: string;
        author?: string;
        comment_id?: number;
        review_id?: number;
        line?: number;
        content?: string;
        /**
         * Present only when this item is the representative of an entity that
         * had other rows in the candidate pool (issue #189). `count` includes
         * the representative, so it is always ≥ 2 when the field is present.
         * Additive: a client that ignores it sees the pre-#189 shape.
         */
        same_entity?: {
          count: number;
          others: Array<{
            /**
             * Carried for the same reason as on the representative: aggregation
             * is what puts a comment / review / older diff *here* instead of in
             * `results`, so without it the rows whose bodies fetch mode exists
             * to return would be the only ones it could not reach.
             */
            vector_id: string;
            type: string;
            url: string;
            updated_at: string;
            score: number;
            commit_sha?: string;
            /** See ResultItem.recency (issue #267). */
            recency?: "latest" | "superseded";
          }>;
        };
        /**
         * Additive recency marker (issue #267), set only when the
         * representative and its same_entity.others hold more than one
         * distinct updated_at: "superseded" = a newer row of the same entity
         * is in the pool, "latest" = newest row in the pool. Never affects
         * ranking or scores. Absent = no newer version in the pool, which is
         * not a claim of being latest.
         */
        recency?: "latest" | "superseded";
      };

      const items: ResultItem[] = filtered.map((f) => {
        const p = payload.get(f.vectorId);
        const r = resolveRow(p);

        // Rows folded into this representative. Kept as references (never
        // dropped) so the caller can still reach every version / comment.
        const folded = collapsedInto.get(f.vectorId) ?? [];
        const entity = entityFields(
          { type: r.type, updated_at: r.updatedAt },
          folded.map((o) => {
            const or = resolveRow(payload.get(o.vectorId));
            return {
              vector_id: o.vectorId,
              repo: or.repo, number: or.number, doc_path: or.docPath, wiki_path: or.wikiPath, file_path: or.filePath, tag_name: or.tagName, comment_id: or.commentId, review_id: or.reviewId,
              type: or.type,
              url: buildResultUrl(or),
              updated_at: or.updatedAt,
              score: o.fusedScore,
              ...(or.type === "diff" ? { commit_sha: or.commitSha } : {}),
            };
          }),
        );

        return {
          vector_id: f.vectorId,
          number: r.number,
          title: "", // Enriched below
          state: r.state,
          type: r.type,
          labels: r.labelsCsv ? r.labelsCsv.split(",").filter(Boolean) : [],
          milestone: r.milestone,
          assignees: r.assigneesCsv ? r.assigneesCsv.split(",").filter(Boolean) : [],
          score: f.fusedScore,
          dense_score: p?.denseScore ?? null,
          sparse_score: p?.sparseScore ?? null,
          dense_rank: f.contributions["dense"] ?? null,
          sparse_rank: f.contributions["sparse"] ?? null,
          // null when reranker was disabled, skipped (≤1 candidate), failed
          // gracefully, or when this row had no content to score; populated
          // otherwise. `rerank_applied: true` guarantees at least one row in
          // the response carries a non-null score.
          rerank_score: rerankScores.get(f.vectorId) ?? null,
          ...(matched ? matchedOutcomes.get(f.vectorId) : {}),
          url: buildResultUrl(r),
          updated_at: r.updatedAt,
          repo: r.repo,
          ...(r.type === "release" ? { tag_name: r.tagName } : {}),
          ...(r.type === "doc" ? { doc_path: r.docPath } : {}),
          ...(r.type === "wiki_doc"
            ? {
                wiki_path: r.wikiPath,
                ...(r.wikiExtension ? { wiki_extension: r.wikiExtension } : {}),
              }
            : {}),
          ...(r.type === "diff"
            ? {
                commit_sha: r.commitSha,
                file_path: r.filePath,
                file_status: r.fileStatus,
                commit_date: r.commitDate,
                commit_author: r.commitAuthor,
              }
            : {}),
          ...(r.type === "issue_comment"
            ? {
                author: r.author,
                comment_id: r.commentId,
              }
            : {}),
          ...(r.type === "pr_review"
            ? {
                author: r.author,
                review_id: r.reviewId,
              }
            : {}),
          ...(r.type === "pr_review_comment"
            ? {
                author: r.author,
                comment_id: r.commentId,
                file_path: r.filePath,
                line: r.line,
                commit_sha: r.commitSha,
              }
            : {}),
          ...entity,
        };
      });

      // Enrich with titles from IssueStore / release store / doc store
      const store = getStore(env);
      for (const item of items) {
        if (item.type === "release" && item.repo && item.tag_name) {
          try {
            const res = await store.fetch(
              new Request(
                `http://store/release?repo=${encodeURIComponent(item.repo)}&tag_name=${encodeURIComponent(item.tag_name)}`,
              ),
            );
            if (res.ok) {
              const record = (await res.json()) as ReleaseRecord;
              item.title = record.name || record.tagName;
            }
          } catch {
            // Best-effort enrichment
          }
        } else if (item.type === "doc" && item.repo && item.doc_path) {
          // Use the file path as the title for docs
          item.title = item.doc_path;
        } else if (item.type === "wiki_doc" && item.repo && item.wiki_path) {
          // Wiki page slug serves as the title; the row's url already points
          // at the rendered wiki page so the slug is sufficient context.
          item.title = item.wiki_path;
        } else if (item.type === "diff") {
          // Title = "{short-sha} {file_path}" so the result list remains
          // scannable without making an additional API call.
          const fp = item.file_path ?? "";
          const sha = item.commit_sha ?? "";
          const shortSha = sha ? sha.slice(0, 7) : "";
          item.title = [shortSha, fp].filter(Boolean).join(" ");
        } else if (item.type === "issue_comment") {
          // Title = "{author} on #{number}" — enough context to skim results.
          const author = item.author ?? "";
          item.title = author ? `${author} on #${item.number}` : `comment on #${item.number}`;
        } else if (item.type === "pr_review") {
          // Title = "{author} {state} on #{number}" — review state gives
          // the classification at a glance (APPROVED / CHANGES_REQUESTED / COMMENTED).
          const author = item.author ?? "";
          const state = item.state || "";
          item.title = author ? `${author} ${state} on #${item.number}` : `review on #${item.number}`;
        } else if (item.type === "pr_review_comment") {
          // Title = "{author} @ {file_path}:{line}" — inline comment location.
          const author = item.author ?? "";
          const fp = item.file_path ?? "";
          const line = item.line ?? 0;
          item.title = author ? `${author} @ ${fp}:${line}` : `inline on #${item.number}`;
        } else if (item.repo && item.number) {
          const title = await storedIssueTitle(store, item.repo, item.number);
          if (title !== null) item.title = title;
        }
      }

      // Optional doc content inlining (search mode).
      if (includeContent) {
        await inlineDocContent(items);
      }

      // ── Optional graph expansion (opt-in; default off leaves everything
      // above unchanged in ranking). Seeds from the final result set, traverses the
      // relationship graph (wiki mention edges and issue Related Issues edges,
      // issue #305), and returns related wiki pages and issues as a
      // SEPARATE axis (issue #234) — never mixed into `results`. Best-effort:
      // any failure returns the keyword axis unchanged with an empty graph
      // axis. `queryNeighbors` already orders by hop ascending and the skip
      // below only removes rows, so the axis stays hop-ordered.
      const graphItems: GraphItem[] = [];
      let memoryIncomplete = retrievalIncomplete;
      if (graphExpand && filtered.length > 0) {
        try {
          // A comment / review row also seeds its issue / PR (issue #307):
          // related-issue edges are keyed on the item, not on its comments.
          const { seeds: seedIds, parentNames } = await graphSeeds(
            filtered.map((f) => {
              const r = resolveRow(payload.get(f.vectorId));
              return { vectorId: f.vectorId, type: r.type, repo: r.repo, number: r.number };
            }),
          );
          const seedSet = new Set(seedIds);
          const neighbors = await queryNeighbors(env.DB_FTS, seedIds, {
            hops: graphHops,
            repo,
            limit: use_memory ? 200 : Math.min(requestedTopK * 2, 30),
          });
          if (use_memory) {
            const strengths: number[] = await memoryCall(env, "strengths", neighbors.map(n => n.path ?? []));
            neighbors.forEach((n, i) => Object.assign(n, { learnedStrength: strengths[i] }));
            neighbors.sort((a, b) => a.hop - b.hop || Number((b as any).learnedStrength) - Number((a as any).learnedStrength));
          }
          const fresh = neighbors.filter((n) => !seedSet.has(n.vectorId)).slice(0, Math.min(requestedTopK * 2, 30));
          if (fresh.length > 0) {
            const enrich = await getDocsByVectorIds(
              env.DB_FTS,
              fresh.flatMap((n) => n.pathNodes ?? [n.vectorId]),
            );
            const slugOf = (vid: string): string =>
              parentNames.get(vid) ?? graphSourceName(payload.get(vid), vid);
            for (const n of fresh) {
              const row = enrich.get(n.vectorId);
              if (!row) continue; // dangling edge (target not indexed) — skip
              graphItems.push(
                Object.assign({ ...buildGraphItem(n, row, slugOf(n.fromVectorId), includeContent), ...(use_memory ? { learned_strength: Number((n as any).learnedStrength) } : {}) },
                  { memory_graph_nodes: (n.pathNodes ?? []).map(id => enrich.get(id) ?? null) }),
              );
            }
            await Promise.all(
              graphItems
                .filter((g) => isIssueOrPull(g.type) && g.repo && g.number > 0)
                .map(async (g) => {
                  const title = await storedIssueTitle(store, g.repo, g.number);
                  if (title !== null) g.title = title;
                }),
            );
          }
        } catch (graphErr) {
          memoryIncomplete = true;
          console.error("graph_expand failed (returning organic results):");
        }
      }

      // ── Sources the best-ranked issues / PRs cite (issue #404) ────────────
      // On by default, apart from both axes: nothing here changes `results`,
      // `graph_results` or the saved trace. An exact-string search asks for the
      // rows holding the string, so `sparse_only` gets none. Best-effort: on a
      // failure the field is absent, since `[]` would claim nothing is cited.
      let citedItems: CitedItem[] | undefined;
      if (fusionMode !== "sparse_only") {
        try {
          // One ranker's scores per search: with the reranker applied, a row it
          // did not score adds nothing.
          const candidates = groups.map(({ representative: f }) => ({
            ...resolveRow(payload.get(f.vectorId)),
            score: rerankApplied ? rerankScores.get(f.vectorId) ?? 0 : f.fusedScore,
          }));
          const cited = await queryCitedItems(env.DB_FTS, candidates, items, CITED_RESULTS_MAX);
          await Promise.all(
            cited.map(async (c) => {
              c.title = (await storedIssueTitle(store, c.repo, c.number)) ?? c.title;
            }),
          );
          citedItems = cited;
        } catch {
          console.error("search: cited_results failed:");
        }
      }

      const hint = literalQueryHint(trimmedQuery, fusionExplicit);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              await remember({
                // Keyword-axis count only (issue #234). Relationship-axis
                // rows are counted by `graph_neighbors` and returned in
                // `graph_results`.
                memory_incomplete: memoryIncomplete,
                count: items.length,
                mode: "search",
                fusion: fusionMode,
                // Literal-token query under an omitted fusion (issue #251):
                // guidance only, results / ranks / scores are untouched.
                ...(hint ? { hint } : {}),
                sort: effectiveSort,
                dense_candidates: denseResult.hits.length,
                sparse_candidates: sparseHits.length,
                ...(matched ? { doc_context_coverage: matchedSearch?.coverage ?? unavailableCoverage() } : {}),
                // Filters that matched no row in the index at all (issue #219).
                // Always present; `[]` means every applied filter matched
                // something, so `count: 0` is a genuine zero-hit result. A
                // listed filter means the population it selects is empty —
                // the value is wrong (for `repo`, typically a bare repository
                // name where the full `owner/repo` slug is required), not the
                // query. Only checked when the candidate set is empty.
                filters_unmatched: filtersUnmatched,
                // rerank metadata:
                //   - rerank_requested: caller-facing flag (default true)
                //   - rerank_applied: whether the cross-encoder actually
                //     ran and re-scored. False when disabled, when there
                //     was ≤1 candidate to rerank, when sort != "relevance",
                //     when the AI call errored / returned an unexpected
                //     shape, or when no candidate had content to score
                //     (graceful fallback to fusion order). True implies at
                //     least one item carries a non-null `rerank_score`.
                rerank_requested: rerankEnabled,
                rerank_applied: rerankApplied,
                since: windowSince ?? null,
                until: windowUntil ?? null,
                graph_expanded: graphExpand,
                graph_neighbors: graphItems.length,
                results: items,
                // Relationship axis (issue #234). Present only when
                // `graph_expand: true`, so the default response stays
                // free of the graph_results field. Ordered by
                // `graph_hop` ascending; carries no ranker score because the
                // axis has none to report.
                ...(graphExpand ? { graph_results: graphItems } : {}),
                ...(citedItems ? { cited_results: citedItems } : {}),
              }),
              null,
              2,
            ),
          },
        ],
      };
      })(args);
      if (result.isError) return result;
      return { ...result, structuredContent: JSON.parse(result.content[0].text) };
    },
  );

  return server;
}

/**
 * Inline raw file content on up to INCLUDE_CONTENT_MAX_DOCS doc / wiki_doc rows.
 * Mutates the rows in place (adds a `content` field). Non-doc rows and rows
 * beyond the cap are left untouched.
 *
 * Doc rows are fetched via the GitHub Contents REST API (authenticated).
 * Wiki_doc rows are fetched from `raw.githubusercontent.com/wiki/...` —
 * GitHub does not expose wiki content through REST, so the public raw URL
 * is the only path. Both branches share the same INCLUDE_CONTENT_MAX_DOCS
 * cap since they target the same surface (rendered documentation) from the
 * caller's perspective.
 *
 * Scope note: top-N doc fetch is a fan-out bound. Callers needing more
 * bodies should page by repeating the search.
 */
async function inlineDocContent<
  T extends {
    type: string;
    repo?: string;
    doc_path?: string;
    wiki_path?: string;
    wiki_extension?: string;
    content?: string;
    content_source?: string;
    content_version?: string;
  },
>(rows: T[], fallbackRepo?: string): Promise<void> {
  const docRows = rows.filter((r) => r.type === "doc");
  const wikiRows = rows.filter((r) => r.type === "wiki_doc");
  if (docRows.length === 0 && wikiRows.length === 0) return;

  const docToFetch = docRows.slice(0, INCLUDE_CONTENT_MAX_DOCS);
  const wikiToFetch = wikiRows.slice(0, INCLUDE_CONTENT_MAX_DOCS);

  const token = getGitHubToken();
  const headers = githubHeaders(token);

  await Promise.all([
    ...docToFetch.map(async (row) => {
      const docPath = row.doc_path;
      const itemRepo = row.repo ?? fallbackRepo ?? "";
      if (!docPath || !itemRepo) return;
      const url = new URL(`${GITHUB_API}/repos/${itemRepo}/contents/${encodeRepoPath(docPath)}`);
      try {
        const res = await fetch(url.toString(), { headers });
        if (!res.ok) return;
        const data = (await res.json()) as {
          content?: string;
          encoding?: string;
        };
        if (typeof data.content !== "string" || data.encoding !== "base64") return;
        const binary = atob(data.content.replace(/\n/g, ""));
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const content = new TextDecoder().decode(bytes);
        const content_version = await hashReturnedContent(content);
        Object.assign(row, { content, content_source: "github_live", content_version });
      } catch {
        // Best-effort inline; a failed fetch leaves `content` unset.
      }
    }),
    ...wikiToFetch.map(async (row) => {
      const pageName = row.wiki_path;
      const itemRepo = row.repo ?? fallbackRepo ?? "";
      const ext = row.wiki_extension || "md";
      if (!pageName || !itemRepo) return;
      const url = `https://raw.githubusercontent.com/wiki/${itemRepo}/${encodeURIComponent(pageName)}.${ext}`;
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "github-rag-mcp/0.1.0" },
        });
        if (!res.ok) return;
        const content = await res.text();
        const content_version = await hashReturnedContent(content);
        Object.assign(row, { content, content_source: "github_live", content_version });
      } catch {
        // Best-effort inline; a failed fetch leaves `content` unset.
      }
    }),
  ]);
}
