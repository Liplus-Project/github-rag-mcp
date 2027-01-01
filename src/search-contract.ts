import { z } from "zod";
import { FETCH_CONTENT_MAX_CHARS, FETCH_MAX_VECTOR_IDS } from "./fetch.js";
export const INCLUDE_CONTENT_MAX_DOCS = 5;
/** Rows `cited_results` holds at most (issue #404). */
export const CITED_RESULTS_MAX = 5;
export const searchInputSchema = z.object({
        doc_context: z.enum(['prefix', 'matched']).optional().default('prefix').describe(
          'Document context. Default prefix preserves existing search. matched requires a nonempty query and type=doc or wiki_doc; scan and vector_ids are rejected. ' +
          'Searches prepared indexed full sources and returns a verified bounded matched_context separately from live include_content, even with rerank=false. ' +
          'doc_context_coverage reports the filtered indexed population before term matching; total=0 means an empty metadata scope, distinct from no term matches. Coverage is read before the candidate batch and may differ under concurrent updates. ' +
          'Unprepared tails cannot be searched. Legacy code-only prefix evidence is retained with code_only_prefix fallback when no full natural-language position exists. Failures retain prefix candidates with explicit fallback reasons.'),
        query: z
          .string().max(4096)
          .optional()
          .describe(
            "Natural language search query. When omitted or empty, the tool " +
              "switches to metadata-only scan mode and results are ordered " +
              "by the timestamp implied by sort (default sort=\"updated_desc\" for empty query).",
          ),
        repo: z
          .string().max(256)
          .optional()
          .describe(
            "Filter by repository — full slug (owner/repo), exact match. " +
              "A bare repository name (\"my-repo\") matches nothing and yields an empty result set; " +
              "search and scan modes flag that case as \"repo\" in the response's filters_unmatched. " +
              "Pass it whenever the question is about a known repository: without it, a near-duplicate from another repository can rank first. " +
              "Leave it unset only when the question spans repositories.",
          ),
        path_prefix: z
          .string().max(256)
          .optional()
          .describe(
            "Filter repository docs by a repository-relative directory prefix before ranking. " +
              "Requires type=\"doc\", a trailing /, no leading /, backslash, NUL, empty, . or .. path segments, " +
              "and at most 64 UTF-8 bytes. Search mode reports an unmatched value as \"path_prefix\" in filters_unmatched.",
          ),
        state: z
          .enum(["open", "closed", "all"])
          .optional()
          .default("all")
          .describe("Filter by state"),
        labels: z
          .array(z.string().max(256)).max(50)
          .optional()
          .describe("Filter by label names (AND logic)"),
        milestone: z
          .string().max(256)
          .optional()
          .describe("Filter by milestone title"),
        assignee: z
          .string().max(256)
          .optional()
          .describe("Filter by assignee login"),
        type: z
          .enum([
            "issue",
            "pull_request",
            "release",
            "doc",
            "wiki_doc",
            "diff",
            "issue_comment",
            "pr_review",
            "pr_review_comment",
            "all",
          ])
          .optional()
          .default("all")
          .describe(
            "Filter by type (default: all). " +
              "\"doc\" = repository docs (files in /docs/ etc.). " +
              "\"wiki_doc\" = GitHub Wiki pages (separate from repo docs; both surfaces co-exist). " +
              "\"diff\" = per-file commit diffs. " +
              "\"issue_comment\" = top-level comments on issues and PRs. " +
              "\"pr_review\" = PR review bodies (approve / request_changes / comment). " +
              "\"pr_review_comment\" = inline per-line review comments on PR diffs.",
          ),
        top_k: z
          .number().int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe("Max results (default: 10, max: 50)"),
        // No .default(): an omitted fusion must stay distinguishable from an
        // explicit "rrf" so the literal-query hint fires only on the former
        // (issue #251). The handler resolves omission to rrf.
        fusion: z
          .enum(["rrf", "dense_only", "sparse_only"])
          .optional()
          .describe(
            "Fusion strategy. Default: rrf (Reciprocal Rank Fusion over dense + sparse). " +
              "dense_only = Vectorize only. sparse_only = D1 FTS5 BM25 only — the sharp choice for an exact string " +
              "(#N, a number, a SHA fragment, an identifier). When fusion is omitted and a search-mode query is a single " +
              "literal token, the response carries hint suggesting sparse_only. Ignored in metadata-only scan mode (empty query).",
          ),
        rerank: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Cross-encoder reranking with @cf/baai/bge-reranker-base. Default: true. " +
              "When enabled, the fused (or single-ranker) candidates are overfetched (top_k × 5, max 50), " +
              "post-filtered, then re-scored by the cross-encoder before being trimmed to top_k. " +
              "Set false to disable (faster, no Workers AI rerank cost; recommended for debugging or " +
              "when query is a short identifier where lexical match is already decisive). " +
              "Ignored in metadata-only scan mode (empty query).",
          ),
        sort: z
          .enum(["relevance", "updated_desc", "created_desc"])
          .optional()
          .describe(
            "Result ordering. Default: \"relevance\" when query is non-empty, \"updated_desc\" when query is empty. " +
              "\"updated_desc\" / \"created_desc\" force time-ordered output and override ranker scores. " +
              "\"created_desc\" orders by creation time only in scan mode: with a query it orders by updated_at, " +
              "because the search index holds no creation time.",
          ),
        since: z
          .string().max(256)
          .optional()
          .describe(
            "ISO 8601 timestamp (inclusive) — keep only results whose updated_at >= since. " +
              "Pair with sort=\"updated_desc\" + empty query for an activity scan. " +
              "Default in scan mode: 7 days back from until (or from now when until is omitted).",
          ),
        until: z
          .string().max(256)
          .optional()
          .describe(
            "ISO 8601 timestamp (exclusive) — keep only results whose updated_at < until. " +
              "In scan mode the [since, until) window is applied inside the index, so any window " +
              "holding rows returns rows however far back it sits; the response carries " +
              "truncated: true when the window holds more than one page (see cursor).",
          ),
        // Longer than the other strings: it carries a row's key, a file path among them.
        cursor: z
          .string().max(16384)
          .optional()
          .describe(
            "Scan mode only: the next_cursor of the previous page, passed back unchanged with otherwise the same parameters, " +
              "to read the page after it. It also keeps the first page's default since when since is omitted. " +
              "Rejected when it cannot be read, or together with query, vector_ids or sort=\"created_desc\".",
          ),
        include_content: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "When true, inline live doc bodies from the GitHub contents API and wiki_doc bodies from raw wiki URLs. " +
              "Successful live bodies carry content_source=github_live and content_version=SHA-256 of the returned text; " +
              "their source_id identifies this live version, separately from the indexed snapshot. " +
              "A row whose body could not be read carries content_error instead: reason=github_status with GitHub's status, " +
              "or reason=fetch_failed for any other failure. The search itself still succeeds. " +
              `Capped at ${INCLUDE_CONTENT_MAX_DOCS} rows of each type. Non-doc rows are unaffected. ` +
              "Graph-axis bodies remain the indexed copy, marked content_source=index."
          ),
        vector_ids: z
          .array(z.string().max(256)).max(FETCH_MAX_VECTOR_IDS)
          .optional()
          .describe(
            "Stored-content fetch. Pass the vector_id values carried by earlier search-mode results " +
              "(scan-mode rows come from the structured store and carry none) to read back the " +
              "body text the index holds for those exact rows, for every type — issue, pull_request, " +
              "issue_comment, pr_review, pr_review_comment, release, diff, doc, wiki_doc. " +
              "Served from D1: no GitHub API call is made. Takes precedence over the other modes — query, " +
              "sort, and every metadata filter are ignored when this is present, because the rows are named " +
              "rather than selected. " +
              "The text is the INDEXED copy of the body (the embedding input), truncated at " +
              `${FETCH_CONTENT_MAX_CHARS} characters — not the live source. Each row carries content_truncated ` +
              "so a prefix is never mistaken for a whole body, and the response carries content_source: \"index\". " +
              "Unknown or stale ids are listed in not_found and the remaining rows still return. " +
              `Max ${FETCH_MAX_VECTOR_IDS} ids per call. ` +
              "Treat vector_id as a handle for a row you just found, not a durable identifier: the id scheme " +
              "has been migrated before and may be again, so do not store one for later use.",
          ),
        graph_expand: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Opt-in GraphRAG expansion (search mode only). When true, after fusion the top " +
              "results seed a traversal of the relationship graph (D1 doc_edges), which holds two " +
              "edge sources: mention edges between wiki Decision-Structure pages (kind \"mention\"), " +
              "and typed edges read from the \"## Related Issues\" lines of issue / PR bodies, whose kind " +
              "is the line's relation label (similar, previously-solved, failed-approach, supersedes, " +
              "depends-on). Related wiki pages and issues / PRs are returned in a separate graph_results " +
              "array marked with graph_hop / graph_from (the seed it was reached from: owner/repo#n for an " +
              "issue / PR, the page slug for a wiki page), each step's kind in graph_path — never mixed " +
              "into results, and carrying no score. " +
              "Default false preserves standard hybrid ranking (no graph traversal, " +
              "no graph_results field).",
          ),
        use_memory: z.boolean().optional().default(false).describe("Order graph candidates within equal hops by your learned strength; keyword ranks and scores unchanged."),
        graph_hops: z
          .number().int()
          .min(1)
          .max(2)
          .optional()
          .default(1)
          .describe(
            "Graph traversal depth for graph_expand (1 or 2). Default 1. Ignored when graph_expand is false.",
          ),
      });
const exclusion = z.object({ location: z.string(), reason: z.string() });
const literalQueryHint = z.object({ reason: z.literal('literal_query'), suggest: z.object({ fusion: z.literal('sparse_only') }), message: z.string() });
const citedResult = z.object({ repo: z.string(), number: z.number().int().positive(), title: z.string(), type: z.string(), url: z.string(), updated_at: z.string(), cited_by: z.array(z.string()).min(1) });
export const searchOutputSchema = z.object({ count: z.number().int().nonnegative(), mode: z.enum(['search','scan','fetch']), hint: literalQueryHint.optional(), results: z.array(z.record(z.string(), z.unknown())).max(50), graph_results: z.array(z.record(z.string(), z.unknown())).max(30).optional(), cited_results: z.array(citedResult).max(CITED_RESULTS_MAX).optional(), trace_id: z.string().optional(), timestamp: z.string().optional(), memory_policy: z.record(z.string(), z.unknown()).optional(), memory_unavailable: z.boolean().optional(), memory_error: z.enum(['retrieval_incomplete', 'memory_save_failed', 'all_sources_unresolved']).optional(),
  memory_recording: z.object({ status: z.enum(['complete', 'partial', 'unresolved']), recorded_sources: z.number().int().nonnegative(), excluded_sources: z.number().int().nonnegative(), exclusions: z.array(exclusion), excluded_graph_paths: z.number().int().nonnegative(), graph_exclusions: z.array(exclusion) }).optional(), feedback_available: z.boolean() }).passthrough();
