# Relationship graph (`graph_expand`, `cited_results`)

## Purpose

Pull back structurally close judgments even when no terms match — mentions between Wiki decision records, and relations written under an issue / PR's `## Related Issues` — on an axis separate from keyword search. Hand back, with every ordinary search, the sources its best-ranked issues / PRs cite: each new issue / PR that cites a past one adds a way to reach it, with nothing asked of the caller.

## Requirements

- **R-1 Mention edges** — When a Wiki page is indexed, a known Wiki slug of the same repository (a page the Wiki lists, or an indexed one) appearing in its body creates a `mention` edge from the page to that slug's page. The edge is recorded even if the target is not yet indexed. Extraction is plain string matching.
- **R-2 Relation edges** — When an issue / PR body is embedded, the edges leaving that item are replaced by what the body declares.
  - The range is from the `## Related Issues` heading to the next heading; code fences inside are not read.
  - Each line of the form `- <relation>: <owner/repo>#<n> — ...` or `- <relation>: #<n> — ...` is one edge. The target may also be the URL `https://github.com/<owner/repo>/issues/<n>` or `/pull/<n>`; what follows the number (`#issuecomment-…` and the like) is not read. The relations are exactly `similar`, `previously-solved`, `failed-approach`, `supersedes` and `depends-on`; other words, and lines where the target does not come first after the colon, create no edge.
  - A bare `#<n>` means the source's own repository, and a repository name differing only in letter case is folded onto the source spelling. Self-references are dropped. When the same target is written on two lines, the first line wins.
  - A metadata-only change leaves edges alone. Deleting the item removes both the edges leaving it and those pointing at it. An edge write failure is logged and does not fail the ingestion.
- **R-3 Traversal** — From the results, edges are walked regardless of direction up to `graph_hops` (1 or 2, default 1). A comment or review row (`issue_comment` / `pr_review` / `pr_review_comment`) also seeds the issue / PR it belongs to, so that item's relation edges are reached; `graph_from` for such a seed is `owner/repo#n`. Every seed, the added item included, is left out of `graph_results`.
- **R-4 Off by default** — `graph_expand` defaults to `false`; then no traversal runs and the response has no `graph_results`. `cited_results` (R-9) does not depend on it.
- **R-5 Axis separation** — With `true`, candidates reached through relations are not mixed into `results` but returned in a separate `graph_results` array, ordered by `graph_hop` ascending. Each entry carries identity fields, `graph_hop`, `graph_from` (the seed: `owner/repo#n` for an issue / PR, the page slug for a Wiki page) and `graph_path` (the kind of each step), and no score fields. `count` counts the keyword axis and `graph_neighbors` the relationship axis. The tool description explains how to read candidates on both axes, keyword only, and relationship only. The `url` of a doc or Wiki entry encodes its path, so it points at that page even when the path contains `#`, `?`, `%` or a space.
- **R-6 Issue / PR entries** — An issue / PR entry in `graph_results` carries `url` = `https://github.com/<owner/repo>/issues/<n>` and `title` = the title saved in the structured store (`owner/repo#n` when absent or unreadable). A title lookup failure does not fail the search.
- **R-7 Rebuilding edges** — `POST /admin/backfill-edges?repo=owner/repo` rebuilds mention edges in bulk from the indexed Wiki bodies, without re-reading GitHub. With `kind=issue` it rebuilds relation and citation edges from the indexed issue / PR bodies the same way, one batch per call (`cursor` / `limit`, default 50, at most 200; pass the returned `nextCursor` back until `done`). An item or Wiki page whose indexed text was cut at the embedding input cap keeps its edges untouched and is counted in `truncatedSkipped`. The Wiki's page list is not re-read, so targets not indexed are matched against the body only when already recorded. Re-running over the same bodies yields the same edges.
- **R-8 Citation edges** — When R-2 rebuilds an item's edges, every other issue / PR its whole body refers to gets a `cites` edge.
  - The forms read are `#<n>`, `<owner/repo>#<n>`, `https://github.com/<owner/repo>/issues/<n>` and `/pull/<n>`. Repository names and self-references are treated as in R-2.
  - Code fences (also inside a list item or a quote) and inline code are not read. Of a link, the destination is read and the text is not. Numbers inside other URLs, or run together with a word, are not references.
  - One target has one edge: a target with a relation edge gets no `cites` edge.
  - `graph_expand` never follows a `cites` edge, so `graph_results` and the paths feedback can reinforce are the same with and without them.
- **R-9 Cited sources** — Search mode returns `cited_results` by default: up to 5 issues / PRs that the best-ranked issues / PRs cite.
  - The starting points are the first 5 issues / PRs of the whole ranking, before `top_k` cuts it; a comment or review row stands for its issue / PR. Repository doc, Wiki, diff and release rows are passed over without counting. An issue / PR that `top_k` cut from `results` can be a starting point. From each, the outbound relation and `cites` edges are followed one step. The reverse direction is not used.
  - A target that is not indexed, or that some row of `results` stands for, is left out; an item that was only ranked, and not returned, is not. The order is the sum of the scores of the starting points citing it, descending; ties go to the one cited by the higher-ranked starting point. The score is the rerank score when the reranker was applied (a row it did not score counts 0) and the fused score otherwise, never both in one search.
  - Each entry carries `repo`, `number`, `title` and `url` (as in R-6), `type`, `updated_at` and `cited_by` (the citing items as `owner/repo#n`), and no score.
  - Filters such as `repo` pick the candidates it starts from; as in `graph_results`, a cited item is not filtered itself.
  - `fusion: "sparse_only"`, scan and fetch do not return the field. When it cannot be built the search still succeeds and the field is absent; `[]` means nothing was found.
  - It changes neither `results` nor `graph_results`, and its entries are not saved in the trace, so they have no `source_id`.
  - It costs one D1 query per search, and one structured-store read per entry for the title.
  - The tool description and the server instructions say what it is, and ask for no new step.

## Scope

- `search` in search mode: `graph_results` with `graph_expand: true`, `cited_results` by default.
- Wiki decision records remain read-only; new judgments live in issue comments and `## Related Issues`.
- Repository docs (`doc`) are never edge endpoints.

## Pass conditions

- **R-1** — Each known slug appearing in the body yields one `mention` edge to the target's vector ID. Part of a longer slug, the page itself, an unknown slug and a page of another repository yield none. A page the Wiki lists gets one even before it is indexed. Indexing the page again replaces its edges. The model is used for the embedding only.
- **R-2** — All five relation labels are read with same-repository and cross-repository targets. A target written as an issue or PR URL reads the same; URLs of other hosts, or of anything but an issue or PR, are not read. Lines outside the section, after the next heading, inside code fences, with unknown words, non-list lines and self-references produce no edges. Editing the body replaces the edges; removing the section removes them. After deletion no edge remains in either direction. Wiki mention edges are untouched by relation-edge rewrites.
  - On failure: when an edge write fails, the item's ingestion still succeeds.
- **R-3** — Relations can be walked with their kinds at 1 and 2 hops. When the top result is a comment on an issue that has edges, the edge targets appear in `graph_results` and the issue itself does not.
- **R-4** — A `graph_expand: false` response has no `graph_results`, and `results` is the same as with `true`. No traversal runs. Leaving `graph_expand` out behaves the same.
- **R-5** — Relationship-axis entries carry no score and carry their seed and hop distance. The keyword / relationship split and the triage rule appear in the contract and description. The URL of a doc or Wiki entry whose path contains `#`, `?`, `%` and a space is encoded while `doc_path` / `wiki_path` is unchanged.
- **R-6** — Issue / PR entries carry an openable URL and `owner/repo#n`; Wiki entries carry URL, path and title. An entry without a path takes the vector ID as its title.
- **R-7** — Issue and PR bodies yield their relation edges across batches; other row types are not read; the title line is not read as body; a truncated item's existing edges stay; a second run yields the same edges. The Wiki rebuild restores missing edges and drops ones the body does not state, keeps an edge to a page not indexed while the body mentions it, leaves a long page whose text was cut alone, calls neither GitHub nor the model, and touches no other repository.
- **R-8** — Each written form yields one edge per target, and the exclusions yield none. A target with a relation edge keeps only that one. Editing the body, deleting the target and rebuilding (R-7) act on `cites` edges as on relation edges. With `cites` edges in the table, traversal reaches the same items over the same paths as without them.
- **R-9** — An ordinary search returns the entries in the stated order with the stated fields, from both edge kinds and across repositories, with one read of the edge table. Docs and diffs filling the top rows do not reduce the starting points, and one below `top_k` counts. The read looks up both tables by index. `results`, `graph_results` and the saved trace equal those of the same search without `cites` edges. A failed read leaves the search and its trace intact.
  - Measured in production after the edges are rebuilt: over the 160 questions of [#404](https://github.com/Liplus-Project/github-rag-mcp/issues/404), the share of sources found is higher with the entries than with the top 10 results alone.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/graph-wiki.workers.test.ts` "wiki mention edges at indexing".
- **R-2** — `src/graph.test.ts`, every test. `src/graph.workers.test.ts` "writes one typed edge per line and traverses them with the relation as path kind", "replaces the edges on a body edit and clears them when the section is gone", "deleteEdgesForVector removes both the item's own edges and the edges pointing at it", "leaves wiki mention edges alone: the two writers never share a source vector ID". `src/poller.test.ts` "rebuilds edges for embedded items only, from the fetched body", "does not let a failed edge write fail the item". Webhook side: [Webhook ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.md) R-9.
- **R-3** — `src/graph.workers.test.ts` "writes one typed edge per line and traverses them with the relation as path kind", "reaches the issue's related-issue edges when the top result is a comment", "adds each parent once, names none already in the results, and adds none for non-comment rows". Two hops: `src/memory-e2e.workers.test.ts` "issue Related Issues edges: url/title/graph_from, confirmed cross-repository two-hop path, rolled_back".
- **R-4** — `src/graph-wiki.workers.test.ts` "graph_expand off".
- **R-5** — `src/mcp-stateless-contract.test.ts` "publishes the keyword / relationship axis split with its triage rule", "carries no ranker score of any kind", "keeps origin and hop distance as the axis's own ordering context". URL encoding: "encodes #, ?, % and a space in a %s row's link and leaves its path as stored" in the same file (`%s` is `doc` / `wiki_doc`).
- **R-6** — `src/mcp-stateless-contract.test.ts` "gives an issue / PR row an openable url and its owner/repo#n name", "resolves the wiki surface: url, path field, title", "falls back to the vector id as title when the row carries no path", "inlines content only when the caller asked for it".
- **R-7** — `src/graph.workers.test.ts` "rebuilds edges from the stored body of issues and PRs, batch by batch", "does not read the title line as the body", "leaves a truncated item's edges alone instead of rebuilding them from a cut body", "skips a row stored under another vector ID than the item's current one". Wiki rebuild: `src/graph-wiki.workers.test.ts` "/admin/backfill-edges for the wiki".
- **R-8** — `src/graph.test.ts` "parseCitedIssues: references anywhere in a body (#404)", "extractIssueEdges: one edge per target, the typed one first (#404)". `src/cited-results.workers.test.ts` "cites edges".
- **R-9** — `src/cited-results.workers.test.ts` "queryCitedItems", "cited_results in a search response". The production measurement is done by hand and recorded in #404.

## Implementation

- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — edge extraction, writes, deletion and traversal
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — assembling `graph_results` and `cited_results`
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-edges`
- [migrations/0002_graph_edges.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0002_graph_edges.sql) — edge table
