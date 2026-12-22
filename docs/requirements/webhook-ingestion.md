# Webhook ingestion

## Purpose

When an issue, PR, release, comment, review or push happens on GitHub, reflect it in the index without waiting for cron, so that search returns current state.

## Requirements

- **R-1 Request verification** — `POST /webhooks/github` is processed only when the sender is a GitHub webhook IP and `X-Hub-Signature-256` equals the HMAC-SHA256 of the body under `GITHUB_WEBHOOK_SECRET`. A disallowed IP gets 403, a missing or mismatching signature 401, an unset secret 500, and nothing is written.
- **R-2 Events handled** — `issues`, `pull_request`, `release`, `push`, `issue_comment`, `pull_request_review` and `pull_request_review_comment` are processed. Any other event gets 202 with `action: "ignored"` and nothing is written.
- **R-3 Issues / PRs / releases** — On create or update, if the body changed, the embedding is rebuilt and the dense index, the sparse index and the structured store are updated. If the body is the same and only state, labels, milestone or assignees changed, both indexes' metadata is updated without re-embedding ([Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-4). A deletion removes the item from both the dense and the sparse index.
- **R-4 Comments and reviews** — Issue / PR comments, PR reviews and inline review comments are indexed against their parent issue / PR number. Nothing is indexed when the sender login ends in `[bot]` or the body is shorter than 10 characters after trimming.
- **R-5 No orphan on comment deletion** — On an issue comment deletion, the structured-store record is kept until both the dense and the sparse deletions succeed. If either of them, or the record deletion, fails, the response is 503.
- **R-6 Push diffs** — Only pushes to the default branch are handled. For each commit in the push, each changed file is indexed as one diff (commit message, file path and patch as input), deleted files and non-`.md` files included.
- **R-7 Push docs** — `.md` docs added or modified by a push to the default branch are re-indexed. When the same push adds and removes a path, the later commit's operation wins.
- **R-8 Doc deletion on push** — For an `.md` doc removed by a push, Vectorize, D1 FTS5 and the structured store are each torn down independently. A failure on one surface does not stop deletion on the others or on later docs. The structured-store record is removed only once the other two surfaces are gone. The response's `deleted` counts docs gone from all three surfaces, so `removed - deleted` is the partial-failure count.
- **R-9 Relationship edges** — When an issue / PR body is embedded, its relationship edges are rebuilt from the body's `## Related Issues`. A metadata-only delivery leaves edges alone. A deletion removes both the edges leaving the item and the edges pointing at it ([Relationship graph](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.md) R-2).

## Scope

- Deployments whose GitHub App webhook points at the Worker's `/webhooks/github`.
- Changes the webhook missed, and history from before the webhook was set up, are covered by [Scheduled ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.md). The Wiki has no webhook and is covered only by [Wiki ingestion](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.md).

## Pass conditions

- **R-1** — A body carrying GitHub's published example signature is accepted. Changing one byte of the body, changing the secret, or a malformed signature (no prefix, empty) gives 401 and no index write.
- **R-2** — An unhandled event (e.g. `star`) gets 202 with `action: "ignored"`.
- **R-3** — After an issue body edit, search returns the new body. A label-only change alters label filtering without an embedding call. A deleted issue no longer appears in search.
- **R-4** — Comments from `[bot]` senders and comments under 10 characters do not appear in search. A human whose login merely contains `bot` is indexed.
- **R-5** — When dense, sparse or record deletion fails mid-way, 503 is returned and the record remains. Resending the same delivery completes the deletion.
- **R-6** — A push to a non-default branch indexes nothing. After a push to the default branch, `type: "diff"` search finds each file of the commit.
- **R-7** — The new content of an `.md` changed by a push is returned by search.
- **R-8** — When the Vectorize delete fails, the FTS5 row and record deletions are still attempted; when the FTS5 delete fails, the record remains. A push with no doc removals runs no deletion.
- **R-9** — Editing the body replaces the edges to match the new body; a metadata-only delivery does not change them. After a deletion, no edge with the item as an endpoint remains.

## Verification

CI runs the root `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `src/webhook.test.ts` "accepts a signature matching GitHub's published example vector", "rejects a tampered body", "rejects a wrong secret", "rejects malformed / unprefixed / empty signatures". The 403, 500 and 401 at the front door, with nothing written: `src/webhook-ingestion.workers.test.ts` "answers 403 and writes nothing when the sender is outside GitHub's hook ranges", "indexes the same delivery from inside GitHub's hook ranges", "answers 500 and writes nothing when the secret is unset", "answers 401 and writes nothing when the signature is missing or does not match". All use an IPv4 sender; an IPv6 sender and a delivery without `CF-Connecting-IP`: none.
- **R-2** — `src/webhook-ingestion.workers.test.ts` "indexes the %s event", "ignores the %s event and writes nothing" (`%s` is the event name; the first covers the seven handled events).
- **R-3** — Metadata-only updates: `src/pipeline/embed-issue.test.ts` "writes both the dense and the sparse side, then advances the baseline" and the rest of that file ([Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-4). From the front door: `src/webhook-ingestion.workers.test.ts` "follows a metadata-only change in both indexes without embedding". Body updates and deletion deliveries: "re-embeds an edited $name body and updates both indexes and the store", "removes a deleted $name from both indexes and leaves the others" in the same file (`$name` is `issue` / `pull request` / `release`).
- **R-4** — `src/pipeline/ingest-filter.test.ts` "flags [bot]-suffixed logins", "passes human logins (including ones containing 'bot')", "rejects short / whitespace-only bodies", "accepts bodies whose trimmed length is at or above the floor".
- **R-5** — `src/webhook-comment-deletion.workers.test.ts` "handles ${failure} and explicit redelivery" (`${failure}` is `fts` / `vector` / `store-response` / `store-throw` / `none`).
- **R-6** — Diff embedding is covered by the tests of [Embedding and indexing](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.md) R-5. From push delivery to index, and the default-branch check: `src/webhook-ingestion.workers.test.ts` "indexes one diff per file of each commit pushed to the default branch", "indexes nothing for a push to another ref", "takes the default branch from the repository, not from a fixed name".
- **R-7** — `src/webhook-ingestion.workers.test.ts` "indexes added docs and re-indexes modified ones with their new content", "keeps a doc a later commit of the same push adds back", "drops a doc a later commit of the same push removes after it was %s" (`%s` is `added` / `modified`).
- **R-8** — `src/webhook-push-docs.test.ts` "tears down all three surfaces for a removed doc", "keeps tearing down the later surfaces when Vectorize fails", "keeps the store record when the FTS5 delete fails", "keeps tearing down the other surfaces when the store DELETE fails", "keeps reaping later docs after one of them fails", "leaves the reap alone when the push removed no docs".
- **R-9** — `src/webhook-issue-edges.workers.test.ts` "rebuilds edges on an embedded edit and leaves them on a metadata-only delivery", "tears down both directions on a deleted delivery".

## Implementation

- [src/webhook.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/webhook.ts) — request verification and per-event handling
- [src/github-ip.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/github-ip.ts) — GitHub webhook IP check
- [src/pipeline/embed-issue.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-issue.ts) — issues / PRs
- [src/pipeline/embed-release.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-release.ts) — releases
- [src/pipeline/embed-comment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-comment.ts) — comments and reviews
- [src/pipeline/ingest-filter.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/ingest-filter.ts) — bot and short-body exclusion
- [src/pipeline/embed-diff.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-diff.ts) — diffs
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — docs
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — relationship edge extraction and deletion
