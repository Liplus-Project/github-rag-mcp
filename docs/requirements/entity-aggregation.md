# Entity aggregation

## Purpose

Keep a file's doc and its diffs, or an issue / PR and its comments, from competing for `top_k` slots, so the caller gets as many independent targets as requested. Folded rows are kept as references, not discarded.

## Requirements

- **R-1 What an entity is** — An entity is decided by what a row refers to.
  - A file's `doc` row and the `diff` row of each commit that changed it are one entity, keyed `file:{repo}:{path}`.
  - An issue and its `issue_comment` rows, and a PR and its `pr_review` / `pr_review_comment` rows, are one entity, keyed `thread:{repo}:{number}`.
  - Different files changed by the same commit, an issue and the PR that closes it, and the same path in different repositories remain separate entities.
  - Each `wiki_doc` and `release` row is its own entity. A row missing its keying value is also an entity on its own.
- **R-2 Representative** — The representative is the highest-ranked row after fusion, rerank or time sort. The newest version is not pinned as representative.
- **R-3 Counting** — `top_k` counts entities. Folding happens after ordering and before the count cut, and does not touch the index.
- **R-4 Returned shape** — A representative that absorbed other rows carries `same_entity: { count, others }`: `count` is the number of rows including the representative (2 or more), and `others` are references to the folded rows (type, URL, update time, score, `vector_id`, commit SHA for diffs, and so on; activity-scan rows have no score or `vector_id`, so their `others` have none either). Results that absorbed nothing carry no such field. The representative's existing fields are unchanged.
- **R-5 Recency marker** — When the `diff` and `doc` rows of one entity hold two or more distinct update times, those rows (representative and `others` alike) carry `recency`: the newest is `latest`, the rest `superseded`. Issues, PRs, comments and reviews never carry it, nor do rows with an unparsable time. `recency` does not affect ranks or scores.

## Scope

- Search-mode and activity-scan results ([Search](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.md) R-5, [Activity scan](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.md)). The relationship axis (`graph_results`) is a separate array and is not aggregated here.
- Copies of the same file in other repositories are not treated as one entity, since the index holds no content identity.

## Pass conditions

- **R-1** — A doc row and the diff rows of the same file become one entity; two files changed by one commit stay two. An issue and the PR that closes it are separate. Wiki pages do not enter the file namespace.
- **R-2** — When an older diff ranks top, it stays as the representative.
- **R-3** — Representatives keep the ordering among themselves; an empty pool gives an empty array.
- **R-4** — Only a representative that absorbed rows carries `same_entity`, and `count` is the number of folded rows + 1.
- **R-5** — An issue and its comments get nothing. In a mixed group, only diff and doc rows are compared. A single time, equal times or unparsable times get nothing.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/aggregate.test.ts` the entityKey groups ("gives a doc row and every diff row of that file one key", "keeps two files touched by ONE commit as two entities (referent, not event)", "keeps the same path in two different repos apart (cross-repo copies are out of scope)", "gives an issue and its top-level comments one key", "gives a PR, its reviews and its inline review comments one key", "keeps an issue and the PR that closes it as two entities", "keeps wiki pages out of the file namespace", "falls back to the row identity when the keying field is missing").
- **R-2** — `src/aggregate.test.ts` "keeps the highest-ranked row as representative and the rest as others", "does not pin the newest version — an older diff ranked top stays the answer".
- **R-3** — `src/aggregate.test.ts` "preserves rank order of the representatives", "returns an empty array for an empty pool", "`subagent への委譲はいつ必須になるのか`: doc + diff of one file collapse", "`wiki sync sidebar integrity check`: one file across two commits collapses".
- **R-4** — `src/hybrid-search.workers.test.ts` "lists an issue's comments under same_entity and leaves the other fields as they were", "gives each folded diff its commit SHA" (search-mode response), "returns folded rows and next_cursor in the response, and records the folded rows as sources (#374)" (scan response). `src/scan.workers.test.ts` "folds an issue and its comments, keeping the newest row's own fields".
- **R-5** — `src/aggregate.test.ts` the markRecency group ("marks nothing for an issue and its comments (issue #269)", "compares only diff/doc rows in a mixed group (issue #269)", "marks older rows superseded and newest latest", "marks nothing for a single row or equal timestamps", "leaves unparsable timestamps unmarked"). `src/scan.workers.test.ts` "marks recency across a file's doc row and its diffs".

## Implementation

- [src/aggregate.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/aggregate.ts) — entity keys, folding, recency marking
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — attaching `same_entity` and `recency` to results
