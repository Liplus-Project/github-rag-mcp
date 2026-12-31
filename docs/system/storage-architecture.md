# Storage architecture

Where the indexes and records live and in what form. What must be satisfied is owned by [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md), [Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md), [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md), [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md) and [Search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.md); the reasons are in [Search decisions](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.md).

## Roles of the stores

| Store | Holds | Source of truth? |
|---|---|---|
| Vectorize (`github-rag-issues`) | Embeddings and filter metadata | No |
| D1 (`github-rag-fts`) | The same bodies as the embedding inputs, the FTS5 indexes, relation edges, document full text | No |
| Durable Object `IssueStore` (SQLite) | Change-detection baselines, activity-scan rows, watermarks, feedback memory | Feedback memory alone has no other copy |
| KV (`OAUTH_KV`) | OAuth clients, grants, tokens | No other copy exists |
| GitHub | Issues, PRs, docs, releases, commits, the Wiki | Yes |

## Vectorize

One index holds every type. 1024 dimensions from `bge-m3`, cosine.

Every vector has `repo`, `number`, `type`, `state`, `labels` (CSV), `milestone`, `assignees` (CSV) and `updated_at`. Each type adds the following.

| `type` | Added metadata |
|---|---|
| `issue`, `pull_request` | `label_0`–`label_3` (first four by name), `assignee_0`, `assignee_1` |
| `release` | `tag_name` |
| `doc` | `doc_path` |
| `wiki_doc` | `wiki_path` (slug), `wiki_extension` |
| `diff` | The commit's SHA, date and author; the file's path and status; blob SHA |
| `issue_comment`, `pr_review`, `pr_review_comment` | Author, comment or review ID. Inline comments also have their file position |

An index allows 10 metadata indexes, and all are used.

- For pre-filtering: `repo`, `type`, `state`, `milestone`, `doc_path`
- Kept for future pre-filtering: `label_0`–`label_3`, `assignee_0`

`assignee_1` is stored and used by the post-filter but has no index.

### Vector ID

`{prefix}:{base64url(sha256(parts joined by NUL))}`, 45–46 bytes (the limit is 64). Vectorize, D1, the graph and search results use the same ID, so dense and sparse hits are matched without another query.

| Prefix | Type | Prefix | Type |
|---|---|---|---|
| `i` | Issue / PR | `c` | One file of a commit diff |
| `r` | Release | `ic` | Issue / PR comment |
| `d` | Doc | `pv` | PR review |
| `w` | Wiki page | `pc` | PR inline comment |

Docs before the migration used the plain-text `{repo}#doc-{path}` as their ID. Every current delete path computes the current ID, so none reaches a vector under an old ID. `/admin/purge-legacy-vectors` rebuilds old IDs from paths and deletes them. Nothing writes the old form any more, so the remainder does not grow and one run per repository is enough.

## D1

### `search_docs` and the two FTS5 tables

`search_docs` is the owning table, one row per vector, unique on `vector_id`.

- `content` is the raw body, used by the rerank input, stored-content fetch and the trigram index.
- `content_fts` is the segmented body, used by the natural-language index.
- `tokenizer_kind` is `nat` or `code` and decides which FTS5 table the row enters. Only `diff` is `code`.
- `doc_path` is a doc's path; Wiki rows put their slug there.

| FTS5 table | Tokenizer | Content source |
|---|---|---|
| `search_docs_nat_fts_v3` | `porter unicode61 remove_diacritics 2` | View `search_docs_nat_content_v3` (`content_fts` where `tokenizer_kind = 'nat'`) |
| `search_docs_code_fts_v2` | trigram | A view of `content` where `tokenizer_kind = 'code'` |

Rules to keep:

- Each FTS5 table's external content is a view narrowed by tokenizer, so the rows the table claims match the rows actually indexed.
- Triggers on `search_docs` (insert, delete, update) do the syncing, with every branch guarded by `tokenizer_kind`. Sending an FTS5 `delete` to a table that never indexed the row corrupts that table.
- To rebuild a table, create a new generation and fill each table with `WHERE tokenizer_kind = ...`. FTS5's `rebuild` is not used.
- The older generations (the two v1 tables and nat v2) are kept but neither read nor written.
- Migration 0006 starts `content_fts` as a copy of `content`. Segmentation exists only in JavaScript, so `/admin/backfill-fts-segments` rewrites existing rows.

Migration 0008 added the identities of comments and reviews (`comment_id`, `review_id`), and 0007 the range lookup on doc paths.

### Document full text

`doc_sparse_sources` holds the full text of docs and Wiki pages, one row per source (unique on `vector_id`), and `doc_sparse_fts_v1` indexes only rows whose full text is held (migration 0009). `search_docs` still owns the metadata, and 0009 does not change the prefix bodies, the FTS5 tables over them, or the vectors.

| Holds | Columns |
|---|---|
| The source version and the prefix it is tied to | `source_version`, `prefix_indexed_at` (when the prefix was indexed), `prefix_revision` (the prefix's generation) |
| Index version | `index_version` (now `full-v1`) |
| Hashes | `source_hash` (blob SHA for docs, body SHA-256 for Wiki), `body_hash`, `raw_hash` |
| Full text | `raw` (path or slug + two newlines + body), `segmented` (from the same Worker segmenter) |
| Sizes | `raw_bytes`, `segmented_bytes`, `row_bytes` (UTF-8 bytes of every string in the row + a fixed 256) |
| State | `coverage` (`full` / `out_of_range`), `reason`, `observed_at` |

- A row over a limit becomes `out_of_range`: the hashes and the reason stay, `raw` and `segmented` are empty. A source that is not valid UTF-8 also becomes `out_of_range`, with only the version and the reason `invalid_utf8`; the hashes, `raw_bytes` and `segmented_bytes` are empty too. A source whose original could not be fetched gets no row.
- `doc_sparse_fts_v1` uses a view of only the `coverage = 'full'` rows as its external content, and triggers follow inserts, updates and deletes.
- The position map behind excerpts is not stored. Each search builds it.
- The prefix's generation is `source_revision` on `search_docs`. A trigger adds 1 for every `UPDATE` that writes `repo`, `type`, `doc_path`, `content`, `updated_at`, `indexed_at` or `source_version` of a doc or Wiki row. It adds 1 even when the values are the same, and not for an update of `source_revision` itself.
- A full-text row belongs to the current prefix only when its version, `prefix_indexed_at` and `prefix_revision` match the `search_docs` row. On a prefix update or delete, triggers remove the full-text row and its index entry, even while full-text storage is off.

### `doc_edges`

```sql
doc_edges(src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)
PRIMARY KEY (src_vector_id, dst_vector_id)   -- indexes: dst_vector_id, repo
```

| Writer | Endpoints | `edge_kind` | `src_slug` / `dst_slug` |
|---|---|---|---|
| `indexWikiEdges` (when a Wiki page is indexed) | Both Wiki | `mention` | Page slugs |
| `indexIssueEdges` (when an issue / PR body is embedded) | Both issue / PR | `similar`, `previously-solved`, `failed-approach`, `supersedes`, `depends-on`, `cites` | `owner/repo#n` |

- `repo` is the source side's repository, even when the target is in another one.
- The target's vector ID is computed, so an edge can be written before the target is indexed.
- A rewrite deletes every edge leaving the source and inserts anew. A line removed from the body removes its edge.
- `deleteEdgesForVector` deletes edges in both directions. Wiki page removal and issue / PR deletion deliveries call it.
- A doc's vector ID is never an endpoint, so doc deletion does not touch edges. If docs become endpoints, add edge removal to doc deletion on both cron and push.

## `IssueStore`

All repositories use one instance, named `global`.

| Table | Primary key | Change-detection baseline |
|---|---|---|
| `issues` | Repository + number | Body hash. State, labels, milestone and assignees are compared too |
| `releases` | Repository + tag | Body hash. The body is stored as well |
| `docs` | Repository + path | Blob SHA |
| `wiki_docs` | Repository + slug | Body hash. Also stores the extension that answered |
| `diffs` | Repository + commit SHA + path | A row means indexed |
| `issue_comments`, `pr_reviews`, `pr_review_comments` | Repository + ID | Body hash |
| `watermarks` | A name per surface | [Ingestion architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.md), "Watermark rows" |
| Six `memory_*` tables | User + trace and so on | [Search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.md) |

Bodies other than release bodies are not stored. Issue titles are, and are attached to search results.

Each `/recent*` path applies the half-open window `[since, until)` to its surface's own time column (`updated_at`, `published_at`, `commit_date`) as an SQL condition, and reads up to `limit` rows newest first, in primary-key order at the same time. `after` continues behind the row it names. The [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md) uses these.

The Durable Object classes that once served MCP (`RagMcpAgent`, `RagMcpAgentV2`) were deleted by the `v3` migration in `wrangler.toml`. `IssueStore` is the only exported class.

## Surfaces a deletion clears

| What disappears | Vectorize | D1 rows | Edges | Record |
|---|---|---|---|---|
| Issue / PR | Deleted | Deleted | Deleted | Deleted once all the others are gone |
| Release, comment, review | Deleted | Deleted | — | Same |
| Doc (cron and push) | Deleted | Deleted | — | Same |
| Wiki page | Deleted | Deleted | Deleted | Same |
| Commit diff | Append-only; commits that deleted a file remain too. Cleared only when an unused repository name is purged or on a re-index | | | |

## What can be rebuilt after a loss

| What | How |
|---|---|
| The Vectorize and D1 indexes, `IssueStore`'s records and watermarks | Re-read from GitHub and rebuilt (cron after `/admin/reset-hashes`). It proceeds within cron's caps, so it takes time |
| Document full text | Goes away with its `search_docs` row. Re-read from GitHub and prepared again with `/admin/backfill-doc-sparse` |
| `mention` and relation edges | Rebuilt from the stored bodies with `/admin/backfill-edges` |
| Feedback memory (`memory_*`) | Not on GitHub, so it cannot be recovered |
| OAuth records in KV | Cannot be recovered. Users sign in again |
