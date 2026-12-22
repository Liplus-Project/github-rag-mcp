/**
 * Remove everything the index holds under one repository name.
 *
 * Layer = L4 Operations (index repair surface)
 *
 * A renamed repository is ingested anew under its new name, since the name is part
 * of every key and vector ID; what the old name left has no other delete path
 * (issue #377). The rows of `search_docs` are the only list of the vector IDs, so a
 * batch deletes its vectors first and its rows only after that succeeded: a failed
 * call leaves the rows in place and is simply repeated.
 */
import type { Env } from "./types.js";

/** Rows removed per call. `deleteByIds` is sent once per call, with at most this many IDs. */
export const DEFAULT_REPO_PURGE_LIMIT = 500;
export const MAX_REPO_PURGE_LIMIT = 500;

export interface PurgeRepoSummary {
  repo: string;
  dryRun: boolean;
  /** Rows removed with their vectors. On a dry run, the rows there are to remove. */
  rows: number;
  /** Edges removed: from the repository's items, and to the removed rows. */
  edges: number;
  /** Structured-store records and watermarks removed; 0 until the rows are gone. */
  records: number;
  /** Rows left for the next call. */
  remaining: number;
  done: boolean;
}

async function count(db: D1Database, sql: string, repo: string): Promise<number> {
  return Number((await db.prepare(sql).bind(repo).first<{ n: number }>())?.n ?? 0);
}

const COUNT_ROWS = `SELECT COUNT(*) AS n FROM search_docs WHERE repo = ?1`;
const EDGES_OF_REPO = `repo = ?1 OR dst_vector_id IN (SELECT vector_id FROM search_docs WHERE repo = ?1)`;

export async function purgeRepo(
  repo: string,
  env: Env,
  opts: { dryRun?: boolean; limit?: number } = {},
): Promise<PurgeRepoSummary> {
  const dryRun = opts.dryRun === true;
  const limit = opts.limit ?? DEFAULT_REPO_PURGE_LIMIT;
  const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("global"));
  const purgeStore = async (): Promise<number> => {
    const response = await store.fetch(
      new Request(`http://store/purge-repo?repo=${encodeURIComponent(repo)}&dry_run=${dryRun}`, {
        method: "POST",
      }),
    );
    if (!response.ok) throw new Error(`store purge failed: ${await response.text()}`);
    return ((await response.json()) as { records: number }).records;
  };

  if (dryRun) {
    const rows = await count(env.DB_FTS, COUNT_ROWS, repo);
    const edges = await count(env.DB_FTS, `SELECT COUNT(*) AS n FROM doc_edges WHERE ${EDGES_OF_REPO}`, repo);
    return { repo, dryRun, rows, edges, records: await purgeStore(), remaining: rows, done: rows === 0 };
  }

  const batch = (
    await env.DB_FTS
      .prepare(`SELECT rowid AS rid, vector_id FROM search_docs WHERE repo = ?1 ORDER BY rowid LIMIT ?2`)
      .bind(repo, limit)
      .all<{ rid: number; vector_id: string }>()
  ).results;
  let edges = 0;
  if (batch.length > 0) {
    await env.VECTORIZE.deleteByIds(batch.map((row) => row.vector_id));
    const last = batch[batch.length - 1].rid;
    const [toRows] = await env.DB_FTS.batch([
      env.DB_FTS
        .prepare(
          `DELETE FROM doc_edges WHERE dst_vector_id IN
             (SELECT vector_id FROM search_docs WHERE repo = ?1 AND rowid <= ?2)`,
        )
        .bind(repo, last),
      env.DB_FTS.prepare(`DELETE FROM search_docs WHERE repo = ?1 AND rowid <= ?2`).bind(repo, last),
    ]);
    edges += toRows.meta?.changes ?? 0;
  }

  const remaining = await count(env.DB_FTS, COUNT_ROWS, repo);
  let records = 0;
  if (remaining === 0) {
    const fromRepo = await env.DB_FTS.prepare(`DELETE FROM doc_edges WHERE repo = ?1`).bind(repo).run();
    edges += fromRepo.meta?.changes ?? 0;
    records = await purgeStore();
  }
  console.log(`${repo} purge-repo: rows=${batch.length} edges=${edges} records=${records} remaining=${remaining}`);
  return { repo, dryRun, rows: batch.length, edges, records, remaining, done: remaining === 0 };
}
