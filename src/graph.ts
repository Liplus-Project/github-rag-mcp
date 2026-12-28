/**
 * D1 graph layer — wiki Decision Structure mentions, and the references issue / PR
 * bodies make to other issues / PRs.
 *
 * Layer = L4 Operations (graph retrieval surface)
 *
 * Additive sibling of fts.ts (sparse / BM25) and Vectorize (dense), with two readers:
 * `queryNeighbors` runs only when the `search` tool is called with `graph_expand=true`
 * and never follows a `cites` edge; `queryCitedItems` reads one step of the outbound
 * issue / PR edges for `cited_results` (issue #404).
 *
 * Two writers, disjoint source vector IDs:
 *
 * - Wiki mention edges (`indexWikiEdges`): when page A's content mentions page B's
 *   slug, an A→B "mention" edge is recorded. Both endpoints are wiki vector IDs
 *   (wikiDocVectorId()). The wiki is read-only now that Decision Structure writes
 *   stopped, but the existing pages and their edges stay.
 * - Related-issue edges (`indexIssueEdges`, issue #305): each
 *   `- <relation>: [owner/repo]#<n> — ...` line under an issue / PR body's
 *   `## Related Issues` heading becomes a typed edge whose `edge_kind` is the
 *   relation label. Every other issue / PR the body refers to becomes a `cites` edge
 *   (issue #404). Both endpoints are issue / PR vector IDs (vectorId()).
 *
 * Every dst vector ID is computed, never looked up, so an edge may dangle at a
 * not-yet-indexed target. Extraction is exact string matching on both sources —
 * no LLM, no lossy relation extraction.
 *
 * Traversal uses a recursive CTE (standard SQLite, no extension) and treats edges
 * as undirected so a query can reach both referencing and referenced neighbors.
 */

import { vectorId, wikiDocVectorId } from "./pipeline/vector-id.js";

/** One outbound edge from a source page. */
export interface DocEdge {
  dstVectorId: string;
  dstSlug: string;
  /** "mention" for wiki edges; a `RELATED_ISSUE_RELATIONS` label or `CITES` for issue edges. */
  edgeKind: string;
}

/** A neighbor produced by graph traversal. */
export interface GraphNeighbor {
  vectorId: string;
  hop: number;
  fromVectorId: string;
  path?: import("./memory.js").SavedEdge[];
  pathNodes?: string[];
}

/** Escape a string for safe inclusion in a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether `content` references the kebab-case `slug` as a standalone token.
 * Requires the slug not to be flanked by [a-z0-9-] so that a slug which is a
 * substring of a longer slug (e.g. "decision-structure" inside
 * "decision-structure-rename-rationale") does not produce a false edge.
 */
export function mentionsSlug(content: string, slug: string): boolean {
  if (slug.length === 0 || !content.includes(slug)) return false;
  const re = new RegExp(`(^|[^a-z0-9-])${escapeRegExp(slug)}([^a-z0-9-]|$)`);
  return re.test(content);
}

/**
 * Extract mention edges from a wiki page's content. For each known slug in the
 * same repo (other than the source) that the content references, emit an edge to
 * its deterministically-computed wiki vector ID.
 */
export async function extractMentionEdges(
  repo: string,
  srcSlug: string,
  content: string,
  knownSlugs: string[],
): Promise<DocEdge[]> {
  const edges: DocEdge[] = [];
  const seen = new Set<string>();
  for (const slug of knownSlugs) {
    if (slug === srcSlug || seen.has(slug)) continue;
    if (mentionsSlug(content, slug)) {
      seen.add(slug);
      edges.push({
        dstVectorId: await wikiDocVectorId(repo, slug),
        dstSlug: slug,
        edgeKind: "mention",
      });
    }
  }
  return edges;
}

/** Fetch the known wiki page slugs for a repo from the FTS content table. */
export async function knownWikiSlugs(
  db: D1Database,
  repo: string,
): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT doc_path FROM search_docs WHERE type = 'wiki_doc' AND repo = ?`,
    )
    .bind(repo)
    .all<{ doc_path: string }>();
  return (res.results ?? [])
    .map((r) => String(r.doc_path ?? ""))
    .filter((s) => s.length > 0);
}

/**
 * Replace all outbound edges for a source node (delete-then-insert) so a re-index
 * of the same page does not accumulate stale edges.
 */
export async function upsertEdges(
  db: D1Database,
  srcVectorId: string,
  repo: string,
  srcSlug: string,
  edges: DocEdge[],
): Promise<void> {
  const now = new Date().toISOString();
  // One insert however many edges there are: a body can cite hundreds of items.
  await db.batch([
    db.prepare(`DELETE FROM doc_edges WHERE src_vector_id = ?`).bind(srcVectorId),
    db
      .prepare(
        `INSERT OR REPLACE INTO doc_edges
           (src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)
         SELECT ?, json_extract(value, '$.dstVectorId'), ?, ?,
                json_extract(value, '$.dstSlug'), json_extract(value, '$.edgeKind'), ?
           FROM json_each(?)`,
      )
      .bind(srcVectorId, repo, srcSlug, now, JSON.stringify(edges)),
  ]);
}

/**
 * Convenience: extract + upsert mention edges for one wiki page. Called from the
 * ingest pipeline right after the page is written to Vectorize + FTS5.
 *
 * `wikiSlugs` are the pages the wiki lists now. The indexed pages alone would
 * miss a mention of a page the walk has not reached yet, and an unchanged source
 * page is not indexed again once the target arrives (issue #354).
 */
export async function indexWikiEdges(
  db: D1Database,
  repo: string,
  srcSlug: string,
  srcVectorId: string,
  content: string,
  wikiSlugs: string[],
): Promise<number> {
  const known = [...(await knownWikiSlugs(db, repo)), ...wikiSlugs];
  const edges = await extractMentionEdges(repo, srcSlug, content, known);
  await upsertEdges(db, srcVectorId, repo, srcSlug, edges);
  return edges.length;
}

/** Result of `backfillWikiEdges`. */
export interface WikiEdgeBackfillResult {
  /** pages whose edges were rebuilt from the stored body. */
  wikiPagesProcessed: number;
  /** edges written across the processed pages. */
  edgesWritten: number;
  /** pages left untouched because the stored text was cut (see `IssueEdgeBackfillResult`). */
  truncatedSkipped: number;
}

/**
 * Rebuild the mention edges of every indexed wiki page of a repository from the
 * text the index stores (no GitHub refetch).
 *
 * The wiki's own page list is not at hand here, so a target that is not indexed
 * is known only from the edges already recorded; such an edge survives as long as
 * the body still mentions it.
 */
export async function backfillWikiEdges(
  db: D1Database,
  repo: string,
  opts: { maxChars: number },
): Promise<WikiEdgeBackfillResult> {
  const pages = await db
    .prepare(
      `SELECT vector_id, doc_path, content FROM search_docs WHERE type = 'wiki_doc' AND repo = ?`,
    )
    .bind(repo)
    .all<{ vector_id: string; doc_path: string; content: string }>();
  const recorded = await db
    .prepare(`SELECT DISTINCT dst_slug FROM doc_edges WHERE repo = ? AND edge_kind = 'mention'`)
    .bind(repo)
    .all<{ dst_slug: string }>();
  const recordedSlugs = (recorded.results ?? []).map((r) => String(r.dst_slug ?? ""));

  const out: WikiEdgeBackfillResult = { wikiPagesProcessed: 0, edgesWritten: 0, truncatedSkipped: 0 };
  for (const page of pages.results ?? []) {
    const content = String(page.content ?? "");
    if (content.length >= opts.maxChars) {
      out.truncatedSkipped++;
      continue;
    }
    out.edgesWritten += await indexWikiEdges(
      db,
      repo,
      String(page.doc_path ?? ""),
      String(page.vector_id ?? ""),
      content,
      recordedSlugs,
    );
    out.wikiPagesProcessed++;
  }
  return out;
}

/**
 * Relation labels a `## Related Issues` line may carry (liplus-language
 * `rules/operations/main-agent-procedures.md` Issue maturity). A line whose label
 * is not one of these produces no edge: the label is the edge kind, and an
 * unrecognised word is not a relation.
 */
export const RELATED_ISSUE_RELATIONS = [
  "similar",
  "previously-solved",
  "failed-approach",
  "supersedes",
  "depends-on",
] as const;

/** One parsed `## Related Issues` entry, before vector IDs are computed. */
export interface RelatedIssueRef {
  relation: (typeof RELATED_ISSUE_RELATIONS)[number];
  repo: string;
  number: number;
}

const RELATED_HEADING = /^ {0,3}##[ \t]+Related Issues[ \t]*#*[ \t]*$/i;
const ANY_HEADING = /^ {0,3}#{1,6}([ \t]|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// `- <relation>: <target>`, the target being `<owner/repo>#<n>`, `#<n>` or the issue's
// or PR's GitHub URL (issue #395). It must be the first thing after the colon; the
// trailing explanation, and whatever follows the number in a URL, is not read.
const RELATED_LINE =
  /^\s*[-*+][ \t]+([A-Za-z][A-Za-z-]*)[ \t]*:[ \t]*(?:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)?#|https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/)(\d+)(?![\w])/;

/**
 * Parse the `## Related Issues` section of an issue / PR body.
 *
 * The section runs from the heading to the next ATX heading of any level.
 * Fenced code blocks are skipped, so a quoted example of the format is not read
 * as a relation. `#<n>` with no repository is the source issue's own repository;
 * a repository written with a different letter case than `repo` is folded onto
 * `repo` (GitHub repository names are case-insensitive, and the vector ID hashes
 * the string). A reference to the source issue itself is dropped.
 */
export function parseRelatedIssues(
  repo: string,
  number: number,
  body: string | null | undefined,
): RelatedIssueRef[] {
  if (!body || !/related issues/i.test(body)) return [];
  const out: RelatedIssueRef[] = [];
  let inSection = false;
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const f = FENCE.exec(line);
    if (fence !== null) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    if (RELATED_HEADING.test(line)) {
      inSection = true;
      continue;
    }
    if (ANY_HEADING.test(line)) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    const m = RELATED_LINE.exec(line);
    if (!m) continue;
    const relation = m[1].toLowerCase();
    if (!(RELATED_ISSUE_RELATIONS as readonly string[]).includes(relation)) continue;
    const written = m[2] ?? m[3];
    const dstRepo =
      written === undefined || written.toLowerCase() === repo.toLowerCase() ? repo : written;
    const dstNumber = Number(m[4]);
    if (!Number.isSafeInteger(dstNumber) || dstNumber <= 0) continue;
    if (dstRepo === repo && dstNumber === number) continue;
    out.push({
      relation: relation as RelatedIssueRef["relation"],
      repo: dstRepo,
      number: dstNumber,
    });
  }
  return out;
}

/** Human-readable endpoint name for an issue / PR edge (`owner/repo#n`). */
export function issueSlug(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/**
 * Typed edges from an issue / PR body's `## Related Issues` section.
 *
 * `doc_edges` keys on (src, dst), so one target carries one edge: when two lines
 * name the same target, the first line's relation is kept.
 */
export async function extractRelatedIssueEdges(
  repo: string,
  number: number,
  body: string | null | undefined,
): Promise<DocEdge[]> {
  const edges: DocEdge[] = [];
  const seen = new Set<string>();
  for (const ref of parseRelatedIssues(repo, number, body)) {
    const dstVectorId = await vectorId(ref.repo, ref.number);
    if (seen.has(dstVectorId)) continue;
    seen.add(dstVectorId);
    edges.push({
      dstVectorId,
      dstSlug: issueSlug(ref.repo, ref.number),
      edgeKind: ref.relation,
    });
  }
  return edges;
}

/** Edge kind of a reference in a body that no `## Related Issues` line types. */
export const CITES = "cites";

// Fences as `parseCitedIssues` reads them: also inside a list item or a quote.
const CITE_FENCE_OPEN = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}(?=[^`]*$)|~{3,})/;
const CITE_FENCE_CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
const BLOCK_START = /^[ \t>]*(?:$|[-*+][ \t]|\d+[.)][ \t]|#{1,6}[ \t]|\|)/;
const CODE_SPAN = /(?<![`\\])(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g;
const MARKDOWN_LINK = /\[[^\[\]\n]{0,300}\]\([ \t]*<?([^()\s<>]*)[^()\n]{0,300}\)/g;
const HTML_LINK = /<a\s[^>]{0,300}?href=["']([^"'>]*)["'][^>]{0,300}>[\s\S]{0,300}?<\/a>/gi;
const ITEM_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/([1-9]\d*)(?!\w)/;
// Tried in order at each position: an issue / PR URL with its tail, any other URL (so
// that nothing inside it is read), `<owner/repo>#<n>`, `#<n>`.
const CITATION =
  /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/([1-9]\d*)(?!\w)(?:[/?#][\w/?#=&%.~-]*)?|https?:\/\/[\w\-.~:/?#@!$&'*+,;=%]+|(?<![\w./-])([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#([1-9]\d*)(?!\w)|(?<![\w/&#])#([1-9]\d*)(?!\w)/g;

/**
 * Issues / PRs an issue / PR body refers to, each once, in order of appearance:
 * `#<n>`, `<owner/repo>#<n>` and GitHub issue / PR URLs (issue #404).
 *
 * Fenced code and inline code are not read. Of a link, the destination is read and the
 * text is not: `[#12](https://github.com/a/b/issues/12)` names `a/b#12` only. The
 * repository name and a self-reference are treated as in `parseRelatedIssues`.
 */
export function parseCitedIssues(
  repo: string,
  number: number,
  body: string | null | undefined,
): { repo: string; number: number }[] {
  if (!body) return [];
  // A code span does not cross a block boundary, so an unpaired backtick is
  // matched within its own paragraph or list item only.
  const blocks: string[] = [""];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (fence !== null) {
      const close = CITE_FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = CITE_FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1];
      blocks.push("");
      continue;
    }
    if (BLOCK_START.test(line)) blocks.push("");
    blocks[blocks.length - 1] += `${line}\n`;
  }

  const linkTarget = (_link: string, url: string) => (ITEM_URL.test(url) ? ` ${url} ` : " ");
  const out = new Map<string, { repo: string; number: number }>();
  for (const block of blocks) {
    const text = block
      .replace(CODE_SPAN, " ")
      .replace(HTML_LINK, linkTarget)
      .replace(MARKDOWN_LINK, linkTarget);
    for (const m of text.matchAll(CITATION)) {
      const digits = m[2] ?? m[4] ?? m[5];
      if (digits === undefined) continue; // some other URL
      const written = m[1] ?? m[3];
      const dstRepo =
        written === undefined || written.toLowerCase() === repo.toLowerCase() ? repo : written;
      const dstNumber = Number(digits);
      if (!Number.isSafeInteger(dstNumber)) continue;
      if (dstRepo === repo && dstNumber === number) continue;
      out.set(issueSlug(dstRepo, dstNumber), { repo: dstRepo, number: dstNumber });
    }
  }
  return [...out.values()];
}

/**
 * Every outbound edge of an issue / PR body: the typed `## Related Issues` edges, then
 * a `cites` edge for each other target. One target carries one edge, the typed one.
 */
export async function extractIssueEdges(
  repo: string,
  number: number,
  body: string | null | undefined,
): Promise<DocEdge[]> {
  const edges = await extractRelatedIssueEdges(repo, number, body);
  const typed = new Set(edges.map((e) => e.dstVectorId));
  for (const ref of parseCitedIssues(repo, number, body)) {
    const dstVectorId = await vectorId(ref.repo, ref.number);
    if (typed.has(dstVectorId)) continue;
    edges.push({ dstVectorId, dstSlug: issueSlug(ref.repo, ref.number), edgeKind: CITES });
  }
  return edges;
}

/**
 * Replace the outbound edges of one issue / PR with what its
 * current body declares. Delete-then-insert on the source vector ID, so a body
 * edit that drops or changes a reference tears down the old edge, and a body with no
 * reference leaves the issue with no outbound edge.
 *
 * Called by the issue / PR ingest paths (cron poller and webhook) after the body
 * was embedded. The edge row's `repo` is the source issue's repository, also for
 * a cross-repository target.
 */
export async function indexIssueEdges(
  db: D1Database,
  repo: string,
  number: number,
  body: string | null | undefined,
): Promise<number> {
  const edges = await extractIssueEdges(repo, number, body);
  await upsertEdges(db, await vectorId(repo, number), repo, issueSlug(repo, number), edges);
  return edges.length;
}

/** Result of one `backfillIssueEdges` batch. */
export interface IssueEdgeBackfillResult {
  /** issue / PR rows read in this batch (current vector-ID generation or not). */
  scanned: number;
  /** items whose edges were rebuilt from the stored body. */
  processed: number;
  /** edges written across the processed items. */
  edgesWritten: number;
  /**
   * Items left untouched because the stored text was cut at the embedding input
   * cap: whatever the body refers to past the cut is not in the index, and the
   * delete-then-insert would tear down edges the live path wrote from the full body.
   */
  truncatedSkipped: number;
  /** rowid to pass back as `cursor`, or null when the repository is exhausted. */
  nextCursor: number | null;
}

/**
 * Rebuild the outbound edges for one batch of a repository's already-indexed
 * issues / PRs from the body text the index stores (no GitHub refetch). Items
 * indexed before an edge kind existed carry none of it until their body next
 * changes; this fills them in.
 *
 * Progress is a plain `search_docs.rowid` cursor, so the walk is resumable and
 * restartable: the per-item write is the same delete-then-insert the live paths
 * run, so re-running it over the same body yields the same edges.
 *
 * Stored text is `title + "\n\n" + body` (`prepareEmbeddingInput`); the body is
 * read after the first blank line. A row whose text reached `maxChars` was
 * truncated and is skipped (see `truncatedSkipped`). A row under a vector ID
 * other than `vectorId(repo, number)` is not the current generation and is
 * skipped too: edges are keyed on the current ID.
 */
export async function backfillIssueEdges(
  db: D1Database,
  repo: string,
  opts: { cursor?: number; limit?: number; maxChars: number },
): Promise<IssueEdgeBackfillResult> {
  const cursor = opts.cursor ?? 0;
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const res = await db
    .prepare(
      `SELECT rowid AS rid, vector_id, number, content
         FROM search_docs
        WHERE repo = ? AND type IN ('issue', 'pull_request') AND rowid > ?
        ORDER BY rowid
        LIMIT ?`,
    )
    .bind(repo, cursor, limit)
    .all<{ rid: number; vector_id: string; number: number; content: string }>();
  const rows = res.results ?? [];

  const out: IssueEdgeBackfillResult = {
    scanned: rows.length,
    processed: 0,
    edgesWritten: 0,
    truncatedSkipped: 0,
    nextCursor: rows.length === limit ? Number(rows[rows.length - 1].rid) : null,
  };
  for (const r of rows) {
    const number = Number(r.number ?? 0);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    if (String(r.vector_id ?? "") !== (await vectorId(repo, number))) continue;
    const content = String(r.content ?? "");
    if (content.length >= opts.maxChars) {
      out.truncatedSkipped++;
      continue;
    }
    const sep = content.indexOf("\n\n");
    const body = sep === -1 ? "" : content.slice(sep + 2);
    out.edgesWritten += await indexIssueEdges(db, repo, number, body);
    out.processed++;
  }
  return out;
}

/** One result row, as far as graph seeding reads it. */
export interface GraphSeedRow {
  vectorId: string;
  type: string;
  repo: string;
  number: number;
}

/** Row types that hang off an issue / PR rather than being one. */
const ITEM_CHILD_TYPES = new Set(["issue_comment", "pr_review", "pr_review_comment"]);

/**
 * Seed vector IDs for graph traversal from the keyword-axis results.
 *
 * Related-issue edges are keyed on the issue / PR vector ID, so a comment or
 * review row seeding as itself reaches none of them. Each such row therefore also
 * seeds its parent item's `vectorId(repo, number)`. The parent is a seed, so
 * `queryNeighbors` does not return it as a neighbor. `parentNames` names each
 * added parent (`owner/repo#n`) for `graph_from`, since the parent is usually not
 * a row of the result set.
 */
export async function graphSeeds(
  rows: GraphSeedRow[],
): Promise<{ seeds: string[]; parentNames: Map<string, string> }> {
  const seeds: string[] = [];
  const seen = new Set<string>();
  const parentNames = new Map<string, string>();
  const add = (id: string): boolean => {
    if (id.length === 0 || seen.has(id)) return false;
    seen.add(id);
    seeds.push(id);
    return true;
  };
  for (const r of rows) add(r.vectorId);
  for (const r of rows) {
    if (!ITEM_CHILD_TYPES.has(r.type) || !r.repo || !(r.number > 0)) continue;
    const parent = await vectorId(r.repo, r.number);
    if (add(parent)) parentNames.set(parent, issueSlug(r.repo, r.number));
  }
  return { seeds, parentNames };
}

/** Remove every edge touching a vector ID (as src or dst). For delete fan-out. */
export async function deleteEdgesForVector(
  db: D1Database,
  vectorId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM doc_edges WHERE src_vector_id = ? OR dst_vector_id = ?`)
    .bind(vectorId, vectorId)
    .run();
}

/**
 * Traverse up to `hops` (1–2) neighbors of the seed vector IDs via a recursive CTE.
 * Edges are followed in both directions, `cites` edges not at all (issue #404).
 * Returns neighbors NOT in the seed set, each with its shortest hop distance and one
 * originating seed.
 */
export async function queryNeighbors(
  db: D1Database,
  seedVectorIds: string[],
  opts: { hops?: number; repo?: string; limit?: number } = {},
): Promise<GraphNeighbor[]> {
  const seeds = [...new Set(seedVectorIds)].filter((s) => s.length > 0);
  if (seeds.length === 0) return [];
  const hops = Math.max(1, Math.min(2, opts.hops ?? 1));
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));

  // Anchor: each seed at depth 0 with itself as origin.
  const seedValues = seeds.map(() => "(?, 0, ?, json_array(), json_array(?))").join(", ");
  const repoFilter = opts.repo ? "AND e.repo = ?" : "";

  const sql = `
    WITH RECURSIVE reach(id, depth, origin, path, nodes) AS (
      SELECT * FROM (VALUES ${seedValues})
      UNION
      SELECT CASE WHEN e.src_vector_id = r.id THEN e.dst_vector_id
                  ELSE e.src_vector_id END,
             r.depth + 1,
             r.origin,
             json_insert(r.path, '$[#]', json_object('repo', e.repo, 'src', e.src_slug, 'dst', e.dst_slug, 'kind', e.edge_kind)),
             json_insert(r.nodes, '$[#]', CASE WHEN e.src_vector_id = r.id THEN e.dst_vector_id ELSE e.src_vector_id END)
        FROM doc_edges e
        JOIN reach r
          ON (e.src_vector_id = r.id OR e.dst_vector_id = r.id)
       WHERE r.depth < ? AND e.edge_kind <> '${CITES}' ${repoFilter}
    )
    SELECT id, MIN(depth) AS hop, origin, path, nodes
      FROM reach
     WHERE depth > 0
     GROUP BY id
     ORDER BY hop ASC
     LIMIT ?
  `;

  const binds: (string | number)[] = [];
  for (const s of seeds) binds.push(s, s, s); // (id, origin, first node)
  binds.push(hops);
  if (opts.repo) binds.push(opts.repo);
  binds.push(limit);

  const res = await db
    .prepare(sql)
    .bind(...binds)
    .all<{ id: string; hop: number; origin: string; path: string; nodes: string }>();

  const seedSet = new Set(seeds);
  return (res.results ?? [])
    .map((r) => ({
      vectorId: String(r.id ?? ""),
      hop: Number(r.hop ?? 0),
      fromVectorId: String(r.origin ?? ""),
      path: JSON.parse(r.path),
      pathNodes: JSON.parse(r.nodes),
    }))
    .filter((n) => n.vectorId.length > 0 && !seedSet.has(n.vectorId));
}

/** Best-ranked issues / PRs whose references `cited_results` is built from. */
export const CITING_ITEMS_MAX = 5;

/** What `queryCitedItems` reads of a ranked row. */
interface CitationRow {
  type: string;
  repo: string;
  number: number;
}

/** One `cited_results` row (issue #404). It has no score to carry. */
export interface CitedItem {
  repo: string;
  number: number;
  /** `owner/repo#n`; the caller replaces it with the stored title. */
  title: string;
  type: string;
  url: string;
  updated_at: string;
  /** The citing items as `owner/repo#n`, in rank order. */
  cited_by: string[];
}

/**
 * Indexed issues / PRs that the best-ranked issues / PRs cite, for `cited_results`.
 *
 * `candidates` is the ranked list before the `top_k` trim. Its first `CITING_ITEMS_MAX`
 * issues / PRs are the starting points, a comment or review standing for its issue / PR
 * and any other row passed over; the outbound typed and `cites` edges are followed one
 * step. An item one of the `returned` rows stands for is left out. Ordered by the summed
 * score of the starting points citing it, ties by the best-ranked one. The scores must
 * all come from one ranker. One D1 query, none without a starting point.
 */
export async function queryCitedItems(
  db: D1Database,
  candidates: (CitationRow & { score: number })[],
  returned: CitationRow[],
  limit: number,
): Promise<CitedItem[]> {
  const isItemRow = (r: CitationRow) =>
    (r.type === "issue" || r.type === "pull_request" || ITEM_CHILD_TYPES.has(r.type)) &&
    r.repo !== "" &&
    r.number > 0;
  const inResults = new Set(returned.filter(isItemRow).map((r) => issueSlug(r.repo, r.number)));
  // Insertion order is rank order, which is what `cited_by` and the tie-break use.
  const citing = new Map<string, { slug: string; score: number }>();
  for (const r of candidates.filter(isItemRow)) {
    if (citing.size === CITING_ITEMS_MAX) break;
    const id = await vectorId(r.repo, r.number);
    if (!citing.has(id)) citing.set(id, { slug: issueSlug(r.repo, r.number), score: r.score });
  }
  if (citing.size === 0) return [];

  const kinds = [CITES, ...RELATED_ISSUE_RELATIONS];
  const marks = (xs: unknown[]) => xs.map(() => "?").join(", ");
  const rows =
    (
      await db
        .prepare(
          `SELECT e.src_vector_id AS src, d.repo, d.number, d.type, d.updated_at
             FROM doc_edges e
             JOIN search_docs d ON d.vector_id = e.dst_vector_id
            WHERE e.src_vector_id IN (${marks([...citing])})
              AND e.edge_kind IN (${marks(kinds)})`,
        )
        .bind(...citing.keys(), ...kinds)
        .all<{ src: string; repo: string; number: number; type: string; updated_at: string }>()
    ).results ?? [];

  const found = new Map<string, { item: CitedItem; score: number; rank: number }>();
  for (const [rank, [src, from]] of [...citing].entries()) {
    for (const row of rows) {
      if (row.src !== src) continue;
      const repo = String(row.repo);
      const number = Number(row.number);
      const slug = issueSlug(repo, number);
      if (inResults.has(slug)) continue;
      const known = found.get(slug);
      if (known) {
        known.score += from.score;
        known.item.cited_by.push(from.slug);
        continue;
      }
      found.set(slug, {
        score: from.score,
        rank,
        item: {
          repo,
          number,
          title: slug,
          type: String(row.type),
          url: `https://github.com/${repo}/issues/${number}`,
          updated_at: String(row.updated_at ?? ""),
          cited_by: [from.slug],
        },
      });
    }
  }
  return [...found]
    .sort(
      ([aSlug, a], [bSlug, b]) =>
        b.score - a.score || a.rank - b.rank || (aSlug < bSlug ? -1 : 1),
    )
    .slice(0, limit)
    .map(([, f]) => f.item);
}

/**
 * Fetch search_docs rows by vector ID, keyed by vector_id. Used to enrich graph
 * neighbors that did not appear in the dense/sparse result sets.
 *
 * The column list is explicit rather than `SELECT *` to leave out `content_fts`.
 * That column is a segmented duplicate of `content` (see ./segment.ts) and no caller
 * reads it, so `*` would roughly double the payload of a query that already runs on
 * the search hot path with up to RERANK_MAX_CANDIDATES rows of full document text.
 */
export async function getDocsByVectorIds(
  db: D1Database,
  vectorIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const ids = [...new Set(vectorIds)].filter((s) => s.length > 0);
  const out = new Map<string, Record<string, unknown>>();
  if (ids.length === 0) return out;
  const placeholders = ids.map(() => "?").join(", ");
  const res = await db
    .prepare(
      `SELECT vector_id, repo, type, state, labels, milestone, assignees, updated_at,
              number, tag_name, doc_path, commit_sha, file_path, file_status,
              commit_date, commit_author, comment_id, review_id, tokenizer_kind, content, indexed_at
         FROM search_docs
        WHERE vector_id IN (${placeholders})`,
    )
    .bind(...ids)
    .all<Record<string, unknown>>();
  for (const r of res.results ?? []) {
    out.set(String(r.vector_id ?? ""), r);
  }
  return out;
}
