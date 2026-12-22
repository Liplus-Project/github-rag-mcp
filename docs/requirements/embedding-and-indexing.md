# Embedding and indexing

## Purpose

Write each ingested GitHub item to both the dense (Vectorize) and the sparse (D1 FTS5) index with the same content, and keep every failure retryable by the next ingestion.

## Requirements

- **R-1 Embedding input** — The model is `@cf/baai/bge-m3` (1024 dimensions, cosine). The input is title and body for issues / PRs / releases, path and body for docs and Wiki pages, commit message, file path and patch for diffs, and author and body for comments and reviews. One input is truncated at 8000 characters.
- **R-2 Change detection** — Change is judged by `sha256(title + "\n\n" + body)` for issues / PRs / releases, blob SHA for docs, and body SHA-256 for Wiki pages; unchanged items are not re-embedded. Diffs are append-only: an indexed `(commit_sha, file_path)` is not rebuilt.
- **R-3 Writing both indexes** — An embedded item is written to Vectorize and to D1 FTS5 `search_docs` under the same vector ID. In FTS5, diffs go to the trigram (code) side and everything else to the natural-language side ([Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md) R-1).
  - Issues / PRs / releases / comments: an FTS5 write failure does not undo the Vectorize write; the next reindex reconciles the sparse side.
  - Docs and Wiki pages: an FTS5 write failure fails the whole item, and the structured store keeps the previous version; the next ingestion retries it.
- **R-4 Metadata-only updates** — When the body is unchanged and only state, labels, milestone or assignees changed, dense and sparse metadata are written independently of each other without embedding. The structured store's comparison baseline advances only when both succeed; if either fails it does not advance, so the next poll or webhook retries. The sparse side is updated even for an item with no vector in Vectorize.
- **R-5 Diff batching** — The files of one commit are embedded together. The cost of one call is "input count × the longest input in the batch", each input measured as its UTF-8 byte length plus 3. Batches are split so that this cost does not exceed 60000. Input order is preserved. An input that alone exceeds 60000 is sent in a call of its own. A failed batch fails only its own files.
- **R-6 Retry on failure** — An item that failed to embed is left in a recognisably incomplete state and retried on the next run (an empty body hash for issues / releases, an unadvanced blob SHA for docs).
- **R-7 Vector IDs** — A vector ID is `{per-surface prefix}:{base64url(sha256(parts joined by NUL))}`; the same input yields the same ID, which fits in 64 bytes. Different surfaces never collide on the same parts.
- **R-8 Dense metadata** — A vector carries repository, type, state, labels (`label_0`–`label_3` plus CSV), milestone, assignees (`assignee_0`–`assignee_1` plus CSV), update time, release tag, doc path, and for diffs commit SHA, file path, file status, commit date, author and blob SHA. Repo, type, state, milestone and doc path serve as pre-filters; `label_0`–`label_3` and `assignee_0` have metadata indexes.

## Scope

- Every ingestion path: webhook ([Webhook ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.md)), cron ([Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md), [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md)) and repair ([Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md)).
- Vectorize allows 10 metadata indexes per index; the R-8 assignment is configured on a freshly created index. Vectorize metadata filters have no cross-field OR, so labels and assignees are handled by post-filtering ([Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-4).

## Pass conditions

- **R-1** — A body over 8000 characters is cut at 8000, and a null body is treated as empty. The diff input contains the file path and the comment input contains the author.
- **R-2** — The body-hash formula is pinned, and moving the title/body boundary changes the hash. Processing an already indexed diff again causes no embedding.
- **R-3** — When a doc's or Wiki page's FTS5 write fails, the item is reported failed and its structured-store record is unchanged. The record is written after the FTS5 row is in. For issues, PRs, releases and comments (reviews included), a failed FTS5 write keeps the vector and the item is recorded as embedded.
- **R-4** — A state-only change writes both dense and sparse and advances the baseline. If either write fails, the baseline does not advance and the next delivery writes again. An item with no vector still gets its sparse state updated and the baseline advanced.
  - On failure: a delivery that changes nothing performs neither write and only advances the baseline.
- **R-5** — An ordinary commit takes one call; every batch costs 60000 or less, and every input is sent exactly once, in order. The batch shapes production rejected (18 files, 16 Japanese files, 44 files) are split into several batches. When one batch is rejected, the files of the other batches are still indexed.
- **R-6** — An item that failed to embed is processed again on the next run ([Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-6, R-7, R-11).
- **R-7** — IDs for the same input are equal, very long input still fits in 64 bytes, and joins of space-containing parts do not collide.
- **R-8** — Each kind's vector carries the required fields. The first four labels in sorted order fill `label_0`–`label_3`, all of them the CSV, and unused slots are empty. A metadata-only update writes the same fields. The setup guide (both languages) creates every metadata index the filters use.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/pipeline/hash.test.ts` "prepareEmbeddingInput joins title/body and passes short input through", "prepareEmbeddingInput treats null body as empty", "prepareEmbeddingInput truncates to MAX_EMBEDDING_INPUT_CHARS", "prepareDiffEmbeddingInput inlines the file path and truncates", "prepareCommentEmbeddingInput prefixes the author and truncates".
- **R-2** — `src/pipeline/hash.test.ts` "computeBodyHash pins the formula sha256(title + '\\n\\n' + body) as hex", "computeBodyHash keeps the title/body boundary (no field-merge collision)". `src/pipeline/embed-diff.test.ts` "reports a fully-indexed commit as done rather than re-embedding it".
- **R-3** — `src/pipeline/embed-doc.test.ts` "reports a doc as failed and leaves its store record alone", "reports a wiki page as failed and leaves its store record alone", "writes the store record once the FTS5 row is in". `src/fts.test.ts` "routes diff to the trigram (code) tokenizer and everything else to nat". `src/pipeline/index-metadata.test.ts` "keeps the %s's vector and records it as embedded".
- **R-4** — `src/pipeline/embed-issue.test.ts` "writes both the dense and the sparse side, then advances the baseline", "skips both mirrors and still advances the baseline when nothing changed", "holds the IssueStore baseline when the sparse write fails", "holds the IssueStore baseline when the dense write fails", "retries on the next delivery because the baseline is still stale", "still writes the sparse state and advances the baseline".
- **R-5** — `src/pipeline/embedding.test.ts` the planEmbeddingBatches and WORKERS_AI_BATCH_CONTEXT_LIMIT groups. `src/pipeline/embed-diff.test.ts` "still sends an ordinary commit as one call", "splits a commit of large patches that a file count would have kept in one call", "splits the 18-file commit shape that an estimated budget let through", "splits the 16-file Japanese commit that a character budget let through", "clears the 44-file commit the watermark has been held on", "keeps each embed call paired with its own slice of files", "loses only the failing batch when one embed call is rejected", "skips files with no patch and reports them separately".
- **R-6** — The tests of [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md) R-6, R-7, R-11.
- **R-7** — `src/pipeline/vector-id.test.ts`, every test ("is deterministic — same inputs produce the same ID" and the rest).
- **R-8** — `src/pipeline/index-metadata.test.ts`, the "dense metadata" and "the metadata indexes the setup creates" groups. That the production Vectorize index really has them is checked in operation (`wrangler vectorize list-metadata-index`).

## Implementation

- [src/pipeline/embedding.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embedding.ts) — embedding calls and batch planning
- [src/pipeline/hash.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/hash.ts) — change-detection hashes and input preparation
- [src/pipeline/vector-id.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/vector-id.ts) — vector IDs
- [src/pipeline/embed-issue.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-issue.ts) — issues / PRs
- [src/pipeline/embed-release.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-release.ts) — releases
- [src/pipeline/embed-comment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-comment.ts) — comments and reviews
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — docs and Wiki pages
- [src/pipeline/embed-diff.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-diff.ts) — diffs
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — FTS5 writes
