/**
 * Doc + wiki page embedding + upsert pipelines.
 *
 * Hosts both `processAndUpsertDoc` (repo docs, blob-SHA change detection done
 * by caller) and `processAndUpsertWikiDoc` (wiki pages, SHA-256 content hash
 * computed in-flow). Both surfaces share the same metadata shape and FTS5
 * column reuse pattern.
 */

import { docSparseEnabled, prepareSparseSource, sparseSourceStatement } from "../doc-sparse.js";
import type { Env, DocRecord, WikiDocRecord } from "../types.js";
import { upsertFtsRow, prepareFtsRow, type FtsUpsertRow } from "../fts.js";
import { indexWikiEdges } from "../graph.js";
import { prepareEmbeddingInput, sha256Hex } from "./hash.js";
import { generateEmbedding } from "./embedding.js";
import { docVectorId, wikiDocVectorId } from "./vector-id.js";
import type { UpsertResult } from "./types.js";

/**
 * Process and upsert a single doc: embed content and upsert to Vectorize + Store.
 *
 * Unlike issues/releases, docs use blob SHA for change detection (handled by the caller).
 * This function always generates an embedding — the caller is responsible for determining
 * whether the doc content has changed.
 *
 * @param env - Worker env bindings (AI, VECTORIZE)
 * @param storeStub - Durable Object stub for IssueStore
 * @param repo - Repository in "owner/repo" format
 * @param path - File path within the repo (e.g. "docs/0-requirements.md")
 * @param content - Decoded file content without a leading BOM; the prefix and the embedding are built from it
 * @param blobSha - Git blob SHA for this version of the file
 * @param invalidUtf8 - `content` stands in for bytes that are not UTF-8, so no full text is kept
 * @param original - Text the full text keeps: `content` with the BOM the file starts with
 * @returns UpsertResult indicating what happened
 */
export async function processAndUpsertDoc(
  env: Env,
  storeStub: DurableObjectStub,
  repo: string,
  path: string,
  content: string,
  blobSha: string,
  invalidUtf8 = false,
  original = content,
): Promise<UpsertResult> {
  const now = new Date().toISOString();

  try {
    // Generate embedding (use path as title, content as body)
    const embeddingInput = prepareEmbeddingInput(path, content);
    const embedding = await generateEmbedding(env.AI, embeddingInput);

    const metadata: Record<string, string | number> = {
      repo,
      number: 0,
      type: "doc",
      state: "active",
      labels: "",
      milestone: "",
      assignees: "",
      updated_at: now,
      doc_path: path,
    };

    // Upsert vector into Vectorize
    const dvid = await docVectorId(repo, path);
    await env.VECTORIZE.upsert([
      {
        id: dvid,
        values: embedding,
        metadata,
      },
    ]);

    // Mirror into D1 FTS5 sparse index.
    // Not caught here: a failed FTS write must fail the whole upsert so the store
    // keeps the old version and the next poll retries the page (issue #282).
    await writeDocFts(env, {
      vectorId: dvid,
      repo,
      type: "doc",
      state: "active",
      labels: "",
      milestone: "",
      assignees: "",
      updatedAt: now,
      docPath: path,
      content: embeddingInput,
      sourceVersion: blobSha,
    }, path, original, invalidUtf8);

    // Upsert doc record into store
    const record: DocRecord = {
      repo,
      path,
      blobSha,
      updatedAt: now,
    };

    await storeStub.fetch(
      new Request("http://store/upsert-doc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(record),
      }),
    );

    return { embedded: true, skippedUnchanged: false, metadataUpdated: false, failed: false };
  } catch (err) {
    console.error(
      `Failed to embed doc ${repo}/${path}:`,
      err instanceof Error ? err.message : String(err),
    );
    return { embedded: false, skippedUnchanged: false, metadataUpdated: false, failed: true };
  }
}

// ── Wiki doc surface ─────────────────────────────────────────

/**
 * Embed and upsert a single wiki page.
 *
 * Mirrors `processAndUpsertDoc` but writes vector / FTS / store records under
 * the `wiki_doc` type. Vector ID prefix `"w:"` keeps wiki rows in their own
 * namespace so they never collide with repo doc rows even when page name and
 * doc path coincide.
 *
 * @param env         Worker env bindings (AI, VECTORIZE, DB_FTS)
 * @param storeStub   Durable Object stub for IssueStore
 * @param repo        Repository in "owner/repo" format (the wiki belongs to {repo}.wiki)
 * @param pageName    GitHub Wiki page slug (dash-separated, e.g., "Home" or "Foo-Bar")
 * @param extension   Markup file extension that serves the page (e.g., "md", "markdown", "org")
 * @param content     Raw markup content fetched from raw.githubusercontent.com/wiki
 * @param wikiSlugs   Every page the wiki lists now, so a mention of one not yet indexed is linked
 * @param invalidUtf8 `content` stands in for bytes that are not UTF-8, so no full text is kept
 * @returns UpsertResult indicating what happened
 */
export async function processAndUpsertWikiDoc(
  env: Env,
  storeStub: DurableObjectStub,
  repo: string,
  pageName: string,
  extension: string,
  content: string,
  wikiSlugs: string[] = [],
  invalidUtf8 = false,
): Promise<UpsertResult> {
  const now = new Date().toISOString();

  try {
    const contentHash = await sha256Hex(content);
    // Generate embedding (use page name as title surrogate, content as body)
    const embeddingInput = prepareEmbeddingInput(pageName, content);
    const embedding = await generateEmbedding(env.AI, embeddingInput);

    const metadata: Record<string, string | number> = {
      repo,
      number: 0,
      type: "wiki_doc",
      state: "active",
      labels: "",
      milestone: "",
      assignees: "",
      updated_at: now,
      wiki_path: pageName,
      wiki_extension: extension,
    };

    const wvid = await wikiDocVectorId(repo, pageName);
    await env.VECTORIZE.upsert([
      {
        id: wvid,
        values: embedding,
        metadata,
      },
    ]);

    // Mirror into D1 FTS5. We reuse the existing `doc_path` column to store
    // the wiki page slug — semantically the same kind of "where did this come
    // from" field, distinguished by the row's `type='wiki_doc'`.
    // Not caught here: a failed FTS write must fail the whole upsert so the store
    // keeps the old version and the next poll retries the page (issue #282).
    await writeDocFts(env, {
      vectorId: wvid,
      repo,
      type: "wiki_doc",
      state: "active",
      labels: "",
      milestone: "",
      assignees: "",
      updatedAt: now,
      docPath: pageName,
      content: embeddingInput,
      sourceVersion: contentHash,
    }, pageName, content, invalidUtf8);

    // Extract + index graph "mention" edges to other wiki pages in this repo.
    // Additive: the default retrieval path never reads these. Failures here must
    // not break indexing of the page itself.
    try {
      await indexWikiEdges(env.DB_FTS, repo, pageName, wvid, content, wikiSlugs);
    } catch (edgeErr) {
      console.error(
        `Failed to index graph edges for wiki ${repo}/${pageName}:`,
        edgeErr instanceof Error ? edgeErr.message : String(edgeErr),
      );
    }

    const record: WikiDocRecord = {
      repo,
      pageName,
      extension,
      contentHash,
      updatedAt: now,
    };

    await storeStub.fetch(
      new Request("http://store/upsert-wiki-doc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(record),
      }),
    );

    return { embedded: true, skippedUnchanged: false, metadataUpdated: false, failed: false };
  } catch (err) {
    console.error(
      `Failed to embed wiki doc ${repo}/${pageName}:`,
      err instanceof Error ? err.message : String(err),
    );
    return { embedded: false, skippedUnchanged: false, metadataUpdated: false, failed: true };
  }
}

async function writeDocFts(env: Env, row: FtsUpsertRow, path: string, body: string, invalidUtf8: boolean): Promise<void> {
  if (!docSparseEnabled(env)) {
    // Preserve the pre-0009 SQL shape as well as the default-off request count.
    await upsertFtsRow(env.DB_FTS, { ...row, sourceVersion: undefined });
    return;
  }
  const indexedAt = new Date().toISOString();
  const source = await prepareSparseSource(row.vectorId, row.type as 'doc' | 'wiki_doc', path, body, row.sourceVersion!, indexedAt, invalidUtf8);
  const result = await env.DB_FTS.batch([
    prepareFtsRow(env.DB_FTS, row, indexedAt),
    sparseSourceStatement(env.DB_FTS, source, {
      vector_id: row.vectorId, repo: row.repo, type: source.type, doc_path: path,
      source_version: row.sourceVersion!, content: row.content, updated_at: row.updatedAt, indexed_at: indexedAt,
    }),
  ]);
  if (!result[1]?.results?.length) throw new Error('Full sparse owner write did not match prefix');
}
