/**
 * Scan mode — the empty-query branch of the `search` tool.
 *
 * Skips Vectorize / FTS5 / reranker entirely and aggregates time-ordered
 * metadata from the IssueStore recency endpoints. This path subsumes the former
 * `list_recent_activity` tool.
 *
 * The window is half-open: [since, until). Both bounds are pushed down to the
 * store so the per-endpoint row cap applies *inside* the window. Filtering
 * `until` on the caller side instead is what made old windows unreachable: the
 * cap selects the newest rows first, and the filter then drops every one of
 * them, so a window holding thousands of rows still read as zero (issue #194).
 *
 * Lives outside `mcp.ts` so the aggregation can be exercised against a real
 * IssueStore in tests without standing up the MCP agent.
 */

import type {
  IssueRecord,
  ReleaseRecord,
  DocRecord,
  WikiDocRecord,
  DiffRecord,
  IssueCommentRecord,
  PRReviewRecord,
  PRReviewCommentRecord,
} from "./types.js";
import { entityFields, entityKey, groupByEntity, type EntityFields } from "./aggregate.js";
import { encodeRepoPath } from "./github-path.js";

/** Result types scan mode can emit; `all` is the union filter value. */
export type ScanType =
  | "issue"
  | "pull_request"
  | "release"
  | "doc"
  | "wiki_doc"
  | "diff"
  | "issue_comment"
  | "pr_review"
  | "pr_review_comment";

export type ScanRow = {
  type: ScanType;
  repo: string;
  number: number;
  title: string;
  state: string;
  labels: string[];
  milestone: string;
  assignees: string[];
  url: string;
  updated_at: string;
  created_at: string;
  tag_name?: string;
  prerelease?: boolean;
  doc_path?: string;
  /** Wiki page slug (wiki_doc rows only) */
  wiki_path?: string;
  /** Wiki page extension (wiki_doc rows only, e.g. "md", "org") */
  wiki_extension?: string;
  commit_sha?: string;
  file_path?: string;
  file_status?: string;
  commit_date?: string;
  commit_author?: string;
  /** Comment / review author login */
  author?: string;
  /** GitHub comment / review id (comment rows only) */
  comment_id?: number;
  /** GitHub review id (pr_review rows only) */
  review_id?: number;
  /** Inline review-comment line number (pr_review_comment rows only) */
  line?: number;
};

/**
 * Reference to a row folded into another one. The identity fields of its type
 * are what source recording reads; a scan row has no `vector_id` and no score.
 */
export type ScanReference = Pick<
  ScanRow,
  | "type"
  | "repo"
  | "number"
  | "url"
  | "updated_at"
  | "doc_path"
  | "wiki_path"
  | "file_path"
  | "tag_name"
  | "comment_id"
  | "review_id"
  | "commit_sha"
>;

/** One returned entity: its representative row plus what the fold adds. */
export type ScanResult = ScanRow & EntityFields<ScanReference>;

/** The subset of a DurableObjectStub scan mode needs. */
export interface ScanStore {
  fetch(request: Request): Promise<Response>;
}

export interface ScanParams {
  repo?: string;
  pathPrefix?: string;
  state?: string;
  labels?: string[];
  milestone?: string;
  assignee?: string;
  type?: ScanType | "all";
  /** Page size the caller asked for (`top_k`), counted in entities. */
  topK: number;
  sort: "relevance" | "updated_desc" | "created_desc";
  since?: string;
  until?: string;
}

export interface ScanOutcome {
  filtersUnmatched: string[];
  incomplete?: boolean;
  rows: ScanResult[];
  /** Window floor actually applied (the caller's `since`, or the default). */
  since: string;
  /**
   * True when the window holds rows beyond the ones returned — either a store
   * endpoint filled its row cap, or the merged set held more rows than one
   * page folds or more than `topK` entities.
   *
   * This is what separates "the window is empty" from "the window is bigger
   * than one response": a caller seeing `truncated: true` knows to walk
   * backwards (`nextUntil`) instead of concluding the rows do not exist.
   */
  truncated: boolean;
  /**
   * `until` for the page after this one, or null when there is none. Never the
   * time of a folded row: that can be older than entities this page left out.
   * Always null for "created_desc", whose order is not the window's.
   */
  nextUntil: string | null;
}

function toReference(row: ScanRow): ScanReference {
  return {
    type: row.type,
    repo: row.repo,
    number: row.number,
    url: row.url,
    updated_at: row.updated_at,
    ...(row.doc_path !== undefined ? { doc_path: row.doc_path } : {}),
    ...(row.wiki_path !== undefined ? { wiki_path: row.wiki_path } : {}),
    ...(row.file_path !== undefined ? { file_path: row.file_path } : {}),
    ...(row.tag_name !== undefined ? { tag_name: row.tag_name } : {}),
    ...(row.comment_id !== undefined ? { comment_id: row.comment_id } : {}),
    ...(row.review_id !== undefined ? { review_id: row.review_id } : {}),
    ...(row.type === "diff" ? { commit_sha: row.commit_sha } : {}),
  };
}

/** Window width used when `since` is omitted. */
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Per-endpoint row cap. Bounded by the store's subrequest / D1 read budget,
 * so overfetch stops here rather than growing with `top_k`.
 */
const STORE_ROW_CAP = 100;

/**
 * Aggregate one scan page from the store's recency endpoints.
 *
 * Endpoints are queried in sequence rather than in parallel to keep the
 * subrequest burst flat; a failing source is skipped, never fatal, so one dead
 * surface cannot empty the whole scan.
 */
export async function runScan(
  store: ScanStore,
  params: ScanParams,
): Promise<ScanOutcome> {
  const { topK, sort, until } = params;

  // With `until` given but no `since`, anchor the default window to the
  // requested upper bound. Anchoring it to "now" would put the floor above the
  // ceiling and return an empty window for every historical query.
  const windowEnd = until ? Date.parse(until) : Number.NaN;
  const anchor = Number.isNaN(windowEnd) ? Date.now() : windowEnd;
  const since =
    params.since ?? new Date(anchor - DEFAULT_WINDOW_MS).toISOString();

  // Overfetch so the type / state / label post-filters can drop rows without
  // starving the final page.
  const storeLimit = Math.min(topK * 5, STORE_ROW_CAP);

  const buildParams = (pathPrefix?: string): URLSearchParams => {
    const p = new URLSearchParams();
    p.set("since", since);
    if (until) p.set("until", until);
    p.set("limit", String(storeLimit));
    if (params.repo) p.set("repo", params.repo);
    if (pathPrefix) p.set("path_prefix", pathPrefix);
    return p;
  };

  const rows: ScanRow[] = [];
  let candidateCount = 0;
  let truncated = false;
  // Newest of the oldest times read by the surfaces that stopped at the cap.
  // Below it, at least one surface holds rows that were not read.
  let floor = null as string | null;

  let incomplete = false;
  const collect = async <T>(
    path: string,
    map: (record: T) => ScanRow,
    pathPrefix?: string,
  ): Promise<void> => {
    try {
      const res = await store.fetch(
        new Request(`http://store/${path}?${buildParams(pathPrefix).toString()}`),
      );
      if (!res.ok) throw new Error("Scan source unavailable");
      const records = (await res.json()) as T[];
      candidateCount += records.length;
      const mapped = records.map(map);
      // A full page means the cap, not the window, ended the read. The floor is
      // taken before any filter, since it states how far the read got.
      if (records.length >= storeLimit) {
        truncated = true;
        const oldest = mapped[mapped.length - 1].updated_at;
        if (floor === null || oldest > floor) floor = oldest;
      }
      rows.push(...mapped.filter((row) => wantType(row.type)));
    } catch {
      incomplete = true;
      // Non-critical; continue with the other sources.
    }
  };

  const type = params.type;
  const wantType = (t: ScanType): boolean => !type || type === "all" || type === t;

  // Issues / PRs (one endpoint, two types)
  if (wantType("issue") || wantType("pull_request")) {
    await collect<IssueRecord>("recent", (r) => ({
      type: r.type,
      repo: r.repo,
      number: r.number,
      title: r.title,
      state: r.state,
      labels: r.labels,
      milestone: r.milestone,
      assignees: r.assignees,
      url: `https://github.com/${r.repo}/issues/${r.number}`,
      updated_at: r.updatedAt,
      created_at: r.createdAt,
    }));
  }

  if (wantType("release")) {
    await collect<ReleaseRecord>("recent-releases", (r) => ({
      type: "release",
      repo: r.repo,
      number: 0,
      title: r.name || r.tagName,
      state: "published",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${r.repo}/releases/tag/${encodeRepoPath(r.tagName)}`,
      updated_at: r.publishedAt,
      created_at: r.createdAt,
      tag_name: r.tagName,
      prerelease: r.prerelease,
    }));
  }

  if (wantType("doc")) {
    await collect<DocRecord>("recent-docs", (d) => ({
      type: "doc",
      repo: d.repo,
      number: 0,
      title: d.path,
      state: "active",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${d.repo}/blob/main/${encodeRepoPath(d.path)}`,
      updated_at: d.updatedAt,
      created_at: d.updatedAt,
      doc_path: d.path,
    }), params.pathPrefix);
  }

  if (wantType("wiki_doc")) {
    await collect<WikiDocRecord>("recent-wiki-docs", (w) => ({
      type: "wiki_doc",
      repo: w.repo,
      number: 0,
      title: w.pageName,
      state: "active",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${w.repo}/wiki/${encodeURIComponent(w.pageName)}`,
      updated_at: w.updatedAt,
      created_at: w.updatedAt,
      wiki_path: w.pageName,
      wiki_extension: w.extension,
    }));
  }

  if (wantType("diff")) {
    await collect<DiffRecord>("recent-diffs", (diff) => ({
      type: "diff",
      repo: diff.repo,
      number: 0,
      title: `${diff.commitSha.slice(0, 7)} ${diff.filePath}`,
      state: "active",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${diff.repo}/commit/${diff.commitSha}`,
      updated_at: diff.commitDate,
      created_at: diff.indexedAt,
      commit_sha: diff.commitSha,
      file_path: diff.filePath,
      file_status: diff.fileStatus,
      commit_date: diff.commitDate,
      commit_author: diff.commitAuthor,
    }));
  }

  if (wantType("issue_comment")) {
    await collect<IssueCommentRecord>("recent-comments", (c) => ({
      type: "issue_comment",
      repo: c.repo,
      number: c.number,
      title: `${c.author} on #${c.number}`,
      state: "active",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${c.repo}/issues/${c.number}#issuecomment-${c.commentId}`,
      updated_at: c.updatedAt,
      created_at: c.createdAt,
      author: c.author,
      comment_id: c.commentId,
    }));
  }

  if (wantType("pr_review")) {
    await collect<PRReviewRecord>("recent-reviews", (r) => ({
      type: "pr_review",
      repo: r.repo,
      number: r.number,
      title: `${r.author} ${r.state} on #${r.number}`,
      state: r.state,
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${r.repo}/pull/${r.number}#pullrequestreview-${r.reviewId}`,
      updated_at: r.updatedAt,
      created_at: r.submittedAt,
      author: r.author,
      review_id: r.reviewId,
    }));
  }

  if (wantType("pr_review_comment")) {
    await collect<PRReviewCommentRecord>("recent-review-comments", (rc) => ({
      type: "pr_review_comment",
      repo: rc.repo,
      number: rc.number,
      title: `${rc.author} @ ${rc.filePath}:${rc.line}`,
      state: "active",
      labels: [],
      milestone: "",
      assignees: [],
      url: `https://github.com/${rc.repo}/pull/${rc.number}#discussion_r${rc.commentId}`,
      updated_at: rc.updatedAt,
      created_at: rc.createdAt,
      author: rc.author,
      comment_id: rc.commentId,
      file_path: rc.filePath,
      line: rc.line,
      commit_sha: rc.commitId,
    }));
  }

  const filtersUnmatched: string[] = [];
  // Any collected candidate proves repo existence, even if post-filters drop it.
  // Partial reads and failed probes must not become evidence of absence.
  if (params.repo && candidateCount === 0 && !incomplete) {
    try {
      const query = new URLSearchParams({ repo: params.repo });
      const res = await store.fetch(new Request(`http://store/scan-repo-exists?${query}`));
      if (!res.ok) throw new Error("Scan repo probe unavailable");
      const result = await res.json() as { exists?: unknown };
      if (result?.exists === false) filtersUnmatched.push("repo");
    } catch {
      // No confirmed mismatch; this does not prove the repo matched.
    }
  }

  // State / milestone / assignee / label post-filters (best-effort over the
  // metadata we have; assignees / labels are already arrays).
  let filtered = rows;
  if (params.state && params.state !== "all") {
    filtered = filtered.filter((r) => r.state === params.state);
  }
  if (params.milestone) {
    filtered = filtered.filter((r) => r.milestone === params.milestone);
  }
  if (params.assignee) {
    const assignee = params.assignee;
    filtered = filtered.filter((r) => r.assignees.includes(assignee));
  }
  const labels = params.labels;
  if (labels && labels.length > 0) {
    filtered = filtered.filter((r) => labels.every((l) => r.labels.includes(l)));
  }
  if (params.pathPrefix) {
    const prefix = params.pathPrefix;
    filtered = filtered.filter(
      (r) => r.type === "doc" && r.doc_path?.startsWith(prefix) === true,
    );
  }

  // Time sort. "created_desc" sorts by created_at; "updated_desc" (the scan
  // default) sorts by updated_at. "relevance" has no meaning here and falls
  // back to updated_desc.
  const sortKey: "updated_at" | "created_at" =
    sort === "created_desc" ? "created_at" : "updated_at";
  filtered.sort((a, b) => (b[sortKey] ?? "").localeCompare(a[sortKey] ?? ""));

  // The window is on updated_at, so only that order can be walked back through it.
  const pageable = sortKey === "updated_at";
  let readTo = pageable ? floor : null;

  // Fold at most one surface's worth of rows a page. Without this bound the
  // folded rows of every surface could pile up in one response, past what a
  // memory trace holds.
  if (filtered.length > storeLimit) {
    if (pageable) {
      const end = filtered[storeLimit - 1].updated_at;
      // Rows sharing the last time stay, so the page is cut only if older ones exist.
      if (filtered[filtered.length - 1].updated_at < end) {
        truncated = true;
        if (readTo === null || end > readTo) readTo = end;
      }
    } else {
      truncated = true;
      filtered = filtered.slice(0, storeLimit);
    }
  }

  // Below this point rows are missing from the page or were never read, and
  // paging back from there would skip them. Leave what is there to a later page.
  const pageFloor = readTo;
  if (pageFloor !== null) filtered = filtered.filter((r) => r.updated_at >= pageFloor);

  // The serial keeps rows without an entity of their own (no `vector_id` here) apart.
  let serial = 0;
  const groups = groupByEntity(filtered, (r) =>
    entityKey({
      vectorId: String(serial++),
      repo: r.repo,
      type: r.type,
      number: r.number,
      docPath: r.doc_path,
      filePath: r.file_path,
    }),
  );
  const page = groups.slice(0, topK);
  const cut = groups.length > page.length;
  if (cut) truncated = true;
  const nextUntil = cut && pageable ? page[page.length - 1].representative.updated_at : pageFloor;

  return {
    rows: page.map((g) => ({ ...g.representative, ...entityFields(g.representative, g.others.map(toReference)) })),
    since,
    truncated,
    nextUntil,
    incomplete,
    filtersUnmatched,
  };
}
