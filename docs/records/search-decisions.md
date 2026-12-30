# Search decisions

Why the current shape of search, the indexes, reranking, aggregation, the relation axis and the responses was chosen, and which alternatives were not taken. What must be satisfied is owned by `docs/requirements/`, and parts and contracts by [Search architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.md) and [Storage architecture](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## Querying both dense and sparse

Requirements: [Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-2 and R-3

- **The goal is recovering working state, not matching words.** `bge-m3` is weak on short identifiers, SHA fragments and proper nouns, and sparse covers those. Fusion reduces misses, and reranking raises precision at the top.
- **Sparse is D1's FTS5.** BM25 is built in, and the Worker reads it as an ordinary table.
- **Fusion uses only ranks.** Dense and sparse scores are on different scales. k = 60 is the value of Cormack et al. (2009) and the default in products such as Elasticsearch, Vespa and Milvus (their current defaults were not rechecked).
- **Labels and assignees are filtered after the search.** Vectorize's metadata filter has no OR across fields, so `label_0 = "bug" OR label_1 = "bug"` cannot be written (rechecked 2026-12-29 in Cloudflare's docs: `$in` works within one field only). If OR across fields arrives, the individual fields can be used for pre-filtering as they are.
- **An index slot goes to `doc_path`.** One index allows 10 (rechecked 2026-12-29), and the slot reserved for future use by `assignee_1` was reassigned. A directory search has to narrow candidates before ranking, or docs outside the prefix take its slots.
- **A path prefix is at most 64 bytes.** Vectorize indexes only the first 64 bytes of a metadata string.

## Vector IDs

Requirements: [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-7, [Index repair](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.md) R-4

- **Hashed.** The plain-text `{repo}#doc-{path}` exceeded the 64-byte limit on long paths. Replaced on 2026-04-19 (`215e2e2`).
- **Vectors under old IDs are removed by a separate path.** Left alone, they answer dense searches with pre-migration content and take a slot from the current row of the same file. Old IDs over 64 bytes are not sent, because they were rejected when written and no vector exists.

## Full-text index

Requirements: [Full-text index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.md)

- **Two tokenizers.** Porter suits word-form differences in natural language; trigram suits partial matches of SHA fragments, CamelCase and file paths.
- **`rebuild` is not used.** FTS5's `rebuild` feeds every row of `search_docs` to both tables and breaks the separation by tokenizer. The older generations are kept so that a repair does not touch corrupted tables.
- **Segmentation happens in the Worker.** `unicode61` splits only at non-alphanumerics, so a run of kana and kanji becomes one token and Japanese phrases matched nothing; search was effectively dense only. D1 cannot load a custom tokenizer (`tokenize = 'icu'` fails with `no such tokenizer: icu`). `Intl.Segmenter` ships with workerd and adds no dependency.
- **Passing index and query through the same segmentation is the condition for correctness.** A wrong split shows up the same way on both sides, so only precision drops.
- **The trigram side gets the raw query.** Inserted spaces would break partial matches.

### Long queries

- **Requiring every token alone returns nothing for long queries.** Measured in production against the same doc: 3 rows for 3 tokens, 2 for about 12, 0 for about 17 (no date was recorded). Natural-language questions fall in that range. Japanese drops sooner because particles become separate tokens, but English drops too.
- **Relaxed is added behind strict.** Strict ranks do not change, so short queries lose no precision. Relaxed shows only for the shortfall, so no query-length threshold is needed.
- **No stopword list.** BM25's IDF weighting brings common words close to 0.
- **Not "retry with OR on 0 rows".** It adds a round trip to D1 and does not fix the case where about 12 tokens return 2 weak rows.
- **If the extra rows read become a problem, drop terms by IDF from `fts5vocab`.** Not by returning to a hand-written stopword list.
- **Trigram stays strict only.** Partial matches of identifiers do not have this drop.

## Reranking

Requirements: [Rerank](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.md)

- **`bge-reranker-base`.** It is called through the same `env.AI` as the embedding, with no added binding. As of 2026-04-16, Cloudflare's AI Search used the same model for reranking.
- **At most 50 candidates.** Chosen between Workers AI Free's 10,000 neurons per day and the commonly used 50–75.
- **Cost estimate.** The unit price is 283 neurons per million tokens (rechecked 2026-12-29). With a 30-token query and 50 candidates × 500 tokens on average, that is about 7.5 neurons per search including the embedding, or about 1,300 searches per day. It is an estimate and has not been compared with actual usage.
- **Bodies are filled in with one query.** Before segmentation, a Japanese query left every candidate dense-only, their empty bodies went to the model, and nothing was ever scored. That cause is gone, but candidates sparse misses still arrive without a body.
- **With no scores at all, it does not claim to have been applied.** An empty result used to be reported as applied, which hid from callers that nothing ran.
- **A primarily English model is accepted.** Ranking quality on Japanese candidates can be lower. Switching to the multilingual `bge-reranker-v2-m3` or an external API (Voyage, Cohere) is decided separately once it proves necessary.
- **Diff input is assembled from path, headline and patch.** Cutting from the start alone lets a long commit message push the patch out. A body that reached the ingestion cap may have lost its real boundaries, so it is cut from the start without reassembly. This does not bring back patch text lost at ingestion, and no measurement shows better search quality.

## Entity aggregation

Requirements: [Entity aggregation](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.md)

- **Collapse at display time and leave the index alone.** Measured in production on 2026-08-01 (`top_k: 10`, rrf with reranking), about 6 of 10 slots held independent information. With `dense_only`, 3 of 5 slots were the same file.
- **Collapse by referent, not by work.** Collapsing versions of one referent does not reduce the number of referents. Collapsing by commit would hide separate files in one slot. So the key has the path and not the commit SHA.
- **An issue and the PR that closes it stay apart.** The `Closes #N` relation is not in the index.
- **The newest version is not pinned as representative.** The answer to "when did this change" is an old diff, and pinning would remove it.
- **Copies in other repositories are not collapsed.** Calling them the same needs a content hash in the index or a guess that normalizes paths, and a guess can collapse different files. If the copy is outdated, that difference is itself information.

## The relation axis

Requirements: [Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md)

- **Returned as a separate array, not mixed into the ranking.** Edges have no weight, so there is no common scale to mix them on. They used to sit at the end of `results` with `score: 0`, indistinguishable from "a candidate scored 0". The fix was to stop mixing, not to invent a score. Within the array, hop order is enough.
- **One fused ranking has no place to report the health of each axis.** That sparse returned 0 rows for Japanese phrases was also noticed only after switching `fusion` to a single side.
- **Extraction is string matching only.** No LLM is used, and the same body gives the same edges.
- **Edges are not rebuilt from truncated bodies.** Stored bodies are cut at 8000 characters. If the section lies in the part cut off, the rebuild would delete edges made from the full body.
- **Comment rows are linked to their issue / PR.** Edges belong to the item, so without that link a top-ranked comment reaches none.
- **Evaluated by real use in production.** Whether it surfaces related judgments is watched in actual searches. No offline evaluation is built for it.
- **Edges of the Wiki's judgment records remain.** New judgments live in issue comments and `## Related Issues`, but the existing Wiki stays as read-only.

## Shape of responses

Requirements: [Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-6 to R-9, [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md), [Content fetch](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.md)

- **One search tool, with uses expressed as parameters.** The older `list_recent_activity`, `get_doc_content` and `get_issue_context` are no longer exposed. The first two became parameters of `search`. `get_issue_context`'s live aggregation (linked PR, branch, CI, sub-issues) was retired; use `gh` or github-webhook-mcp for it. The index is a snapshot and cannot promise live aggregation.
- **Content fetch is not a tool.** That would bring the removed `get_doc_content` back under another name.
- **`vector_ids` and `include_content` are not one flag.** Their origins differ, and so do the reasons for their caps. One promise would cover two behaviors.
- **`content_truncated` is derived from length.** A body whose real length is exactly the cap is also called truncated. An error in that direction costs one re-read; the opposite would pass a fragment off as the whole.
- **Unknown IDs do not stop the other rows.** The ID scheme has changed once and may change again.
- **Stored bodies stay at 8000 characters.** The embedding cap doubles as the storage cap. For docs and the Wiki, [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md) holds full text separately.
- **An unmatched filter is reported in its own field.** A short repository name or a prefix with no docs returns the same shape as "nothing was there". An agent that chains searches takes 0 rows as a normal intermediate result and moves on.
- **It is checked only on 0 rows.** One row already proves the filter matched. The repository is checked before the path, so that a correct path is not called wrong under a wrong repository.
- **Unfiltered by default, with the moment to pass `repo` in the tool description.** Questions that span repositories must keep working. When the question is about a known repository, the caller passes `repo`; without it, a near-duplicate from another repository can rank first.
- **Short names are not completed.** That would need a rule for names that match several repositories.
- **Literal queries only get a hint.** Under default fusion, even when the right row is first in sparse, dense neighbours that do not contain the string are mixed in and the right row is overlooked. The hint suggests `sparse_only` without changing the results. English words spelled only with hex letters, such as `defaced`, do not get it.
- **The time window is applied in SQL.** When `until` was applied after reading, the cap took the newest side first, and an old window looked empty however many thousand rows it held.
- **Truncation is always stated.** A tool that cannot tell "none" from "not fully read" reports gaps that do not exist and overlooks ingestion that did happen. That mistake was made twice in one day while rechecking a gap.
- **`since` is filled in even when only `until` is given.** Using 7 days before now would make an empty window whose lower bound is newer than its upper bound.

## Usage records

Requirements: [Search feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.md)

- **Having records and strengthening is not evidence of better search quality.** Claiming that needs a separate evaluation.

## Matched excerpts

Requirements: [Document full text and matched context](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.md)

- **No trigram index over the full text.** Code matches use the prefix index as an auxiliary vote, and say so when no position is available.
- **The budgets are initial engineering values.** They were not measured against the runtime's CPU or heap.
