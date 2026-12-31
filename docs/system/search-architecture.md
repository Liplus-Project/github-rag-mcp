# Search architecture

What one `search` call does and in what order, and which part does it. What must be satisfied is owned by [Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md), [Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md), [Rerank](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.md), [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md), [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md), [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md), [Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md) and [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md); the reasons are in [Search decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.md).

## Modes

| Priority | Condition | Mode | Reads |
|---|---|---|---|
| 1 | `vector_ids` is present | Stored-content fetch (`src/fetch.ts`) | D1 |
| 2 | `query` is empty or omitted | Activity scan (`src/scan.ts`) | `IssueStore` |
| 3 | Otherwise | Search mode (`src/mcp.ts`) | Vectorize, D1, Workers AI, and `IssueStore` to finish the results |

## Order of search mode

1. Check the shape of the filters, and build the dense filter and the sparse SQL conditions from the same parameters.
2. Set the internal fetch size to `min(top_k × 5, 50)`, the same on every path. The final aggregation removes rows, so extra rows are needed even without reranking.
3. Run dense (embed the query with `bge-m3`, then `VECTORIZE.query`) and sparse (D1 FTS5) in parallel.
4. Only when both dense and sparse returned 0 rows, check for unmatched filters: the repository first, then the path prefix inside it.
5. Fuse with RRF (k = 60).
6. Filter by labels, assignee and time window. Labels are looked up in the individual fields, then in the CSV.
7. Only when `rerank` is on, `sort` is `relevance` and there are 2 or more candidates, fill in missing bodies from D1 in one query and rerank.
8. If `sort` is a time order, reorder by update time.
9. Collapse rows of the same entity and cut to `top_k`.
10. Add titles, `include_content` bodies, `graph_results` and `cited_results`.
11. Identify the sources and save the trace ([Search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.md)).

If any of the additions fails (body backfill, titles, graph, citations, trace), the search itself still returns.

## Fusion

`score(d) = Σ 1 / (60 + rank_r(d))`. `rank_r(d)` is the 1-based rank in ranker `r`; a ranker that missed contributes 0. Dense and sparse scores are on different scales, so only ranks are used. A row only one side found still gets partial credit.

`fusion` set to `dense_only` or `sparse_only` runs a single ranker, for debugging or when only meaning or only literal text is wanted. The tool description also says to use `sparse_only` when looking for an exact string.

## The sparse query

`src/fts.ts` joins three arms with `UNION ALL` in one statement.

| Arm | Table | Query | Order |
|---|---|---|---|
| nat strict | `search_docs_nat_fts_v3` | Every token of the segmented query | `tier` first, then BM25 |
| nat relaxed | Same | Any one token of the segmented query | Same (after strict) |
| code strict | `search_docs_code_fts_v2` | Every token of the raw query | Same |

Relaxed rows show only in the places strict could not fill. The better of duplicate `vector_id` rows is kept before cutting. Relaxed walks the posting list of every token, so longer queries read more rows.

Segmentation is `Intl.Segmenter` in `src/segment.ts`; indexing and searching go through the same function.

## Rerank input

`@cf/baai/bge-reranker-base` is called through the same `env.AI` binding as the embedding. The Worker has no tokenizer, so the 512-token window is estimated in characters: the query is cut at 200 and the pair at 1700. `rerank: false` suits short identifier queries that literal matching alone decides, and debugging, and costs no Workers AI usage.

- Candidates found by sparse use the body at hand. Dense-only candidates use bodies read from D1 `search_docs` in one batched query, never one query per candidate.
- Workers AI rejects the whole call if any `contexts[].text` is empty (error 5006), so empty candidates are removed first.
- A diff is assembled from its path, commit headline and the start of its patch. Stored bodies, embeddings, indexes and IDs do not change, so no re-index is needed. With `doc_context: matched`, the matched excerpt is used as is.

## The relation axis

- With `graph_expand: true`, `queryNeighbors` walks 1–2 hops of edges in both directions with `WITH RECURSIVE`, without following `cites`. It reads `min(top_k × 2, 30)`; with `use_memory` it reads up to 200, reorders, then cuts to the same number.
- The seeds are the vector IDs of the returned results, plus the issue / PR that each comment or review row belongs to.
- How the caller reads the two axes: on both, two independent paths agreed (the strongest signal); keyword only, the words matched; relationship only, the vocabulary did not match but the entry is structurally adjacent.
- `cited_results` is a separate query: it picks seeds from the ranking before the cut and reads edges one hop, outgoing only.
- `src/memory-api.ts` verifies which paths may be strengthened. The strength key is `[repo, src_slug, dst_slug, edge_kind]`; the two writers' `edge_kind` values never overlap, so keys do not collide.

## Activity scan

It reads up to `min(top_k × 5, 100)` rows per surface from `IssueStore`'s `/recent*`, merges them into one order and collapses entities. The rules for order and `cursor` are in [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md).

## Three origins of body text

| Field | Origin | What the cap is based on |
|---|---|---|
| `content` of `vector_ids` | D1 `search_docs`: the embedding input itself (at most 8000 characters) | The number of IDs the caller named (at most 50) |
| `include_content` bodies | The current file on GitHub: the contents API for docs, raw for the Wiki | The number of requests to GitHub (5 per type) |
| `matched_context` | A contiguous part of the original text in D1 `doc_sparse_sources` | 1 MiB of original text in total, 1400 UTF-16 units each |

## Matched excerpts

Only with `doc_context: matched`, `src/matched-context.ts` takes over the sparse query and the excerpts. `graph_results` does not change.

### Finding candidates

One D1 batch runs these arms.

| Arm | Table | Sources covered |
|---|---|---|
| Full text strict / relaxed | `doc_sparse_fts_v1` | Sources whose full text matches the current prefix and `index_version` |
| Prefix strict / relaxed | `search_docs_nat_fts_v3` | All others (unprepared, out of range, old version) |
| Code strict | `search_docs_code_fts_v2` | Both. Auxiliary evidence, placed in the same tier as strict |

- Every arm filters by `repo`, `type`, `state`, `milestone`, `path_prefix`, `labels`, `assignee`, `since` and `until` on `search_docs` before its count cut. Default search applies labels, assignee and time after fusion.
- The arms cover different corpora, so BM25 scores are not compared. Strict comes first; inside a tier, rows are ordered by `1 / (60 + rank)` of their rank in the arm, ties by `vector_id`. The better vote of a duplicate vector is kept, and the list is cut at the internal fetch size (at most 50) before fusion with dense.
- The code arm matches only rows whose `tokenizer_kind` is `code`. Ingestion today writes docs and Wiki pages as `nat`, so only old rows still stored as `code` can match. There is no trigram index over the full text.
- With `fusion: dense_only` no arm runs; only coverage is counted.

### Building the excerpt

Excerpts are built for candidates left after filtering and body backfill whose body is not empty (at most 50).

1. Read only versions, byte counts and fragment candidates first.
2. Allot the 1 MiB of original text in keyword-rank order, then `vector_id` order. A candidate that does not fit is skipped and later ones are still considered.
3. Read original text at most 5 at a time, and build position maps one at a time. The maps are not stored.
4. Cut the excerpt after confirming the version, hashes (body, source, raw), path, byte counts, that re-segmentation matches, that the fragment is unique, and surrogate boundaries. The excerpt carries its source version and the body, source, raw and excerpt hashes. `start` and `end` are UTF-16 positions in the single string path + two newlines + body.

A candidate without an excerpt stays in the results, with its usual body and `matched_context_fallback`.

| Reason | Meaning |
|---|---|
| `unprepared`, `stale_source`, `out_of_range` | No full text; it does not match the current prefix or index version; it is over a limit or not valid UTF-8 |
| `no_full_sparse_position`, `code_only_prefix` | Full text exists but no full-text arm matched (a dense-only candidate, for example); only code matched, so there is no position |
| `source_budget`, `request_budget`, `candidate_limit` | Over the per-source limits, the total of original text, or the 50 candidates |
| `source_changed_or_missing`, `version_mismatch` | Updated or deleted while being read |
| `missing_source`, `byte_mismatch`, `path_mismatch`, `hash_mismatch`, `segmentation_mismatch` | The stored full text failed a check |
| `ambiguous_fragment`, `invalid_span` | The fragment is not unique, or cannot be mapped safely onto the original |
| `full_index_unavailable`, `source_read_failed`, `validation_failed`, `missing_base_content` | The index or the original could not be read, a check threw, or the usual body is empty too |

### Counting coverage

Coverage (`doc_context_coverage`) is counted by a separate `SELECT` before the candidates, so it can differ slightly under concurrent updates. `status` is `complete` when `full` equals `total`, `partial` when it is 1 or more, `unprepared` when it is 0, and `unavailable` (counts are `null`) when the full-text index cannot be read. A `total` of 0 means no source is in scope; `status` is then `complete`, which does not mean the whole repository is prepared. A nonzero `total` with no candidates means sources exist but no term matched.
