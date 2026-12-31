/** Deleting many vectors at once, within what Vectorize takes in one call. */
import type { Env } from "./types.js";

/**
 * IDs per `deleteByIds` call. Production refused 500 with `VECTOR_DELETE_ERROR (code = 40007): too many ids in
 * payload; max id count is 100, got 500` (issue #428).
 */
export const VECTOR_DELETE_MAX_IDS = 100;

/**
 * Delete the given vectors, one batch after another. Throws at the first batch that
 * fails; the batches before it are already deleted, and deleting them again is harmless,
 * so the caller repeats the whole list.
 */
export async function deleteVectors(index: Env["VECTORIZE"], ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += VECTOR_DELETE_MAX_IDS) {
    await index.deleteByIds(ids.slice(i, i + VECTOR_DELETE_MAX_IDS));
  }
}
