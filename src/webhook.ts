import { docSparseEnabled, gitBlobSha, isValidUtf8 } from "./doc-sparse.js";
/**
 * GitHub webhook receiver — signature verification, IP allowlist, and event routing.
 *
 * Verifies incoming webhook requests using HMAC-SHA256 signature
 * and GitHub IP allowlist, then routes to per-event handlers for
 * issues, pull requests, releases, and push (docs) events.
 */

import type { Env } from "./types.js";
import { githubReadToken } from "./github-app-auth.js";
import { isGitHubWebhookIP } from "./github-ip.js";
import { encodeRepoPath } from "./github-path.js";
import {
  processAndUpsertIssue,
  processAndUpsertRelease,
  processAndUpsertDoc,
  processAndUpsertCommitDiff,
  fetchCommitDetail,
  ingestIssueComment,
  ingestPRReview,
  ingestPRReviewComment,
  vectorId,
  releaseVectorId,
  docVectorId,
  issueCommentVectorId,
  prReviewVectorId,
  prReviewCommentVectorId,
  type GitHubIssueData,
  type GitHubReleaseData,
  type GitHubCommentData,
  type GitHubPRReviewData,
  type GitHubPRReviewCommentData,
} from "./pipeline.js";
import { deleteFtsRow } from "./fts.js";
import { deleteEdgesForVector, indexIssueEdges } from "./graph.js";

/**
 * Verify GitHub webhook signature using WebCrypto HMAC-SHA256.
 *
 * Validates the X-Hub-Signature-256 header against the body's HMAC via
 * crypto.subtle.verify, which compares in constant time. The previous approach
 * recomputed the digest and string-compared it with `===`, which early-exits on
 * the first mismatched character and leaks the expected signature through response
 * timing (#167). Behavior is unchanged: a correct signature returns true, anything
 * else returns false.
 */
export async function verifyGitHubSignature(
  secret: string,
  body: string,
  signature: string,
): Promise<boolean> {
  const prefix = "sha256=";
  if (!signature.startsWith(prefix)) return false;
  const hex = signature.slice(prefix.length);
  // An HMAC-SHA256 digest is 32 bytes = exactly 64 hex chars. Reject any other
  // shape before touching crypto so malformed input fails fast and uniformly.
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;

  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  // verify() recomputes the HMAC and compares it in constant time.
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(body));
}

/**
 * Handle incoming GitHub webhook request.
 *
 * Auth chain: IP allowlist -> signature verification -> event routing.
 * Routes to per-event handlers for issues, PRs, releases, and push events.
 * Unknown event types return 202 with `action: "ignored"`.
 */
export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  // 1. IP allowlist check
  const ipAllowed = await isGitHubWebhookIP(request);
  if (!ipAllowed) {
    return new Response("Forbidden", { status: 403 });
  }

  // 2. Signature verification
  if (!env.GITHUB_WEBHOOK_SECRET) {
    return new Response("Webhook secret not configured", { status: 500 });
  }

  const signature = request.headers.get("X-Hub-Signature-256");
  if (!signature) {
    return new Response("Missing signature", { status: 401 });
  }

  const body = await request.text();
  const valid = await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, signature);
  if (!valid) {
    return new Response("Invalid signature", { status: 401 });
  }

  // 3. Parse event and route to handler
  const eventType = request.headers.get("X-GitHub-Event") ?? "unknown";
  const payload = JSON.parse(body);

  // Obtain IssueStore Durable Object stub
  const storeId = env.ISSUE_STORE.idFromName("global");
  const storeStub = env.ISSUE_STORE.get(storeId);

  switch (eventType) {
    case "issues":
    case "pull_request":
      return handleIssueOrPREvent(eventType, payload, env, storeStub);
    case "release":
      return handleReleaseEvent(payload, env, storeStub);
    case "push":
      return handlePushEvent(payload, env, storeStub);
    case "issue_comment":
      return handleIssueCommentEvent(payload, env, storeStub);
    case "pull_request_review":
      return handlePRReviewEvent(payload, env, storeStub);
    case "pull_request_review_comment":
      return handlePRReviewCommentEvent(payload, env, storeStub);
    default:
      return jsonResponse(202, {
        received: true,
        event: eventType,
        action: "ignored",
      });
  }
}

// ── Helpers ──────────────────────────────────────────────────

/** Build a JSON response with the given status and body. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Check whether a file path matches the doc file pattern.
 * Matches all .md files in the repository.
 */
function isDocFile(path: string): boolean {
  return path.endsWith(".md");
}

/**
 * Fetch file content via GitHub Contents API.
 * Returns the decoded UTF-8 text, its source bytes and the blob SHA GitHub reports
 * for it. The SHA cannot be recomputed from the text: decoding strips a BOM (issue
 * #417) and replaces bytes that are not UTF-8 (issue #427).
 */
async function fetchFileContent(
  repo: string,
  path: string,
  token: string,
): Promise<{ content: string; bytes: Uint8Array; sha: string }> {
  const url = `https://api.github.com/repos/${repo}/contents/${encodeRepoPath(path)}`;

  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "github-rag-mcp/0.1.0",
    },
    cache: "no-store",
  } as RequestInit);

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GitHub Contents API error ${resp.status} for ${path}: ${text}`);
  }

  const data = (await resp.json()) as { content: string; encoding: string; sha: string };
  if (data.encoding !== "base64") {
    throw new Error(`Unexpected encoding ${data.encoding} for ${path}`);
  }

  const binary = atob(data.content.replace(/\n/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { content: new TextDecoder("utf-8").decode(bytes), bytes, sha: data.sha };
}

// ── Deletion ────────────────────────────────────────────────

/** What a deletion delivery removes, and where its store record sits. */
interface DeletionTarget {
  event: string;
  action: string;
  /** Names the item in the log. */
  label: string;
  vectorId: string;
  /** Store path and query of the item's record. */
  storePath: string;
  /** Index surfaces beyond Vectorize and FTS5. */
  extraSurfaces?: Array<[surface: string, remove: () => Promise<unknown>]>;
}

/**
 * Remove one item from every index surface, then its structured-store record.
 *
 * Each index surface is attempted even when another failed. The record is removed
 * only once they are all gone, so a partial teardown stays identifiable. Every
 * step accepts an item that is already gone: redelivering the same event
 * completes the deletion. Nothing here schedules a retry.
 *
 * Returns the 503 to answer with when something was left behind, or null when
 * the item is gone everywhere.
 */
async function deleteItem(
  env: Env,
  storeStub: DurableObjectStub,
  target: DeletionTarget,
): Promise<Response | null> {
  const { event, action, label, vectorId: vid } = target;
  const partial = { received: true, event, action, result: "partial_delete" };
  const attempt = async (surface: string, remove: () => Promise<unknown>): Promise<boolean> => {
    try {
      await remove();
      return true;
    } catch (err) {
      console.error(
        `Webhook: failed to delete ${surface} for ${label} (${vid}):`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  };

  let indexGone = true;
  for (const [surface, remove] of [
    ["vector", () => env.VECTORIZE.deleteByIds([vid])],
    ["FTS5 row", () => deleteFtsRow(env.DB_FTS, vid)],
    ...(target.extraSurfaces ?? []),
  ] as NonNullable<DeletionTarget["extraSurfaces"]>) {
    if (!(await attempt(surface, remove))) indexGone = false;
  }
  if (!indexGone) return jsonResponse(503, { ...partial, canonical_retained: true });

  const recordGone = await attempt("store record", async () => {
    const response = await storeStub.fetch(
      new Request(`http://store/${target.storePath}`, { method: "DELETE" }),
    );
    if (!response.ok) throw new Error(`Store deletion failed (status ${response.status})`);
  });
  return recordGone ? null : jsonResponse(503, partial);
}

// ── Per-event handlers ──────────────────────────────────────

/**
 * Handle `issues.*` and `pull_request.*` webhook events.
 *
 * For deleted events: removes the item through `deleteItem`, every graph edge
 * touching it included.
 * For all other actions: upserts via the shared pipeline, then rebuilds the
 * item's related-issue edges when its body was embedded.
 */
async function handleIssueOrPREvent(
  eventType: "issues" | "pull_request",
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const action = payload.action as string;
  const repo = (payload.repository as { full_name: string }).full_name;

  // Extract the issue/PR object — key differs by event type
  const raw = eventType === "pull_request"
    ? (payload.pull_request as Record<string, unknown>)
    : (payload.issue as Record<string, unknown>);

  const number = raw.number as number;

  // Handle deletion. Diff rows are append-only and therefore not covered here.
  // The edge teardown removes both directions: this item's own related-issue
  // edges, and the edges other issues' `## Related Issues` lines point at it
  // (issue #305).
  if (action === "deleted") {
    const vid = await vectorId(repo, number);
    const failure = await deleteItem(env, storeStub, {
      event: eventType,
      action,
      label: `${repo}#${number}`,
      vectorId: vid,
      storePath: `issue?repo=${encodeURIComponent(repo)}&number=${number}`,
      extraSurfaces: [["graph edges", () => deleteEdgesForVector(env.DB_FTS, vid)]],
    });
    if (failure) return failure;
    return jsonResponse(202, {
      received: true,
      event: eventType,
      action,
      repo,
      number,
      result: "deleted",
    });
  }

  // Map webhook payload to GitHubIssueData shape expected by pipeline
  const issueData: GitHubIssueData = {
    number,
    title: raw.title as string,
    body: (raw.body as string | null) ?? null,
    state: raw.state as "open" | "closed",
    labels: ((raw.labels as Array<{ name: string }>) ?? []),
    milestone: (raw.milestone as { title: string } | null) ?? null,
    assignees: ((raw.assignees as Array<{ login: string }>) ?? []),
    created_at: raw.created_at as string,
    updated_at: raw.updated_at as string,
    pull_request: eventType === "pull_request"
      ? { url: (raw.url as string) }
      : (raw.pull_request as { url: string } | undefined),
    html_url: raw.html_url as string,
  };

  const result = await processAndUpsertIssue(env, storeStub, repo, issueData);

  // Related-issue edges follow the embedded body (issue #305). `embedded` is
  // true exactly when the body changed and was indexed, so an `edited` delivery
  // that rewrote or removed a `## Related Issues` line replaces the old edges
  // here; a metadata-only change leaves them as they are. Best-effort, like the
  // wiki mention edges: a failed edge write must not fail the delivery.
  if (result.embedded) {
    try {
      await indexIssueEdges(env.DB_FTS, repo, number, issueData.body);
    } catch (err) {
      console.error(
        `Failed to index related-issue edges for ${repo}#${number}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return jsonResponse(202, {
    received: true,
    event: eventType,
    action,
    repo,
    number,
    result: {
      embedded: result.embedded,
      skippedUnchanged: result.skippedUnchanged,
      metadataUpdated: result.metadataUpdated,
      failed: result.failed,
    },
  });
}

/**
 * Handle `release.*` webhook events.
 *
 * For deleted events: removes the release through `deleteItem`.
 * For all other actions: upserts via the shared pipeline.
 */
async function handleReleaseEvent(
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const action = payload.action as string;
  const repo = (payload.repository as { full_name: string }).full_name;
  const raw = payload.release as Record<string, unknown>;
  const tagName = raw.tag_name as string;

  // Dropping the record is what lets a release re-created under the same tag and
  // body be embedded again: change detection would match a record left behind.
  if (action === "deleted") {
    const vid = await releaseVectorId(repo, tagName);
    const failure = await deleteItem(env, storeStub, {
      event: "release",
      action,
      label: `release ${repo}@${tagName}`,
      vectorId: vid,
      storePath: `release?repo=${encodeURIComponent(repo)}&tag_name=${encodeURIComponent(tagName)}`,
    });
    if (failure) return failure;
    return jsonResponse(202, {
      received: true,
      event: "release",
      action,
      repo,
      tagName,
      result: "deleted",
    });
  }

  const releaseData: GitHubReleaseData = {
    id: raw.id as number,
    tag_name: tagName,
    name: (raw.name as string | null) ?? null,
    body: (raw.body as string | null) ?? null,
    prerelease: (raw.prerelease as boolean) ?? false,
    created_at: raw.created_at as string,
    published_at: (raw.published_at as string | null) ?? null,
    html_url: raw.html_url as string,
  };

  const result = await processAndUpsertRelease(env, storeStub, repo, releaseData);

  return jsonResponse(202, {
    received: true,
    event: "release",
    action,
    repo,
    tagName,
    result: {
      embedded: result.embedded,
      skippedUnchanged: result.skippedUnchanged,
      metadataUpdated: result.metadataUpdated,
      failed: result.failed,
    },
  });
}

/**
 * Handle `push` webhook events — processes doc file changes.
 *
 * Only processes pushes to the default branch.
 * Filters commit file lists for `docs/**\/*.md` and `README.md`.
 * Added/modified files are fetched and embedded; removed files are deleted from
 * Vectorize, D1 FTS5, and the structured store — each surface independently, so
 * one failing surface cannot strand the others (issue #206).
 *
 * Exported for tests; production callers reach it through `handleWebhook`.
 */
export async function handlePushEvent(
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const repo = (payload.repository as { full_name: string; default_branch: string }).full_name;
  const defaultBranch = (payload.repository as { default_branch: string }).default_branch;
  const ref = payload.ref as string;

  // Only process pushes to the default branch
  if (ref !== `refs/heads/${defaultBranch}`) {
    return jsonResponse(202, {
      received: true,
      event: "push",
      action: "ignored",
      reason: "non-default branch",
      ref,
    });
  }

  // Collect unique file paths from all commits, categorised by change type
  const commits = (payload.commits as Array<{
    id?: string;
    added: string[];
    modified: string[];
    removed: string[];
  }>) ?? [];

  const addedOrModified = new Set<string>();
  const removed = new Set<string>();

  for (const commit of commits) {
    for (const path of commit.added) {
      if (isDocFile(path)) {
        addedOrModified.add(path);
        removed.delete(path);     // override earlier removal
      }
    }
    for (const path of commit.modified) {
      if (isDocFile(path)) {
        addedOrModified.add(path);
        removed.delete(path);
      }
    }
    for (const path of commit.removed) {
      if (isDocFile(path)) {
        removed.add(path);
        addedOrModified.delete(path);  // override earlier add
      }
    }
  }

  // ── Per-commit diff indexing ────────────────────────────────
  // Runs alongside the .md live-doc path above. Each commit becomes N vectors
  // (one per file-with-patch). Failures on one commit do not interrupt the
  // others — counts are aggregated into the response.
  let diffsEmbedded = 0;
  let diffsSkipped = 0;
  let diffsFailed = 0;
  let diffCommitsProcessed = 0;
  let diffCommitsFailed = 0;

  for (const commit of commits) {
    const sha = commit.id;
    if (!sha) continue;

    try {
      const detail = await fetchCommitDetail(repo, sha, await githubReadToken(env));
      const result = await processAndUpsertCommitDiff(env, storeStub, repo, detail);
      diffsEmbedded += result.embedded;
      diffsSkipped += result.skipped;
      diffsFailed += result.failed;
      diffCommitsProcessed++;
    } catch (err) {
      console.error(
        `Webhook: failed to index diff for ${repo}@${sha}:`,
        err instanceof Error ? err.message : String(err),
      );
      diffCommitsFailed++;
      // continue — other commits should still be processed
    }
  }

  // Nothing doc-related in this push — but diff indexing may still have work.
  if (addedOrModified.size === 0 && removed.size === 0) {
    return jsonResponse(202, {
      received: true,
      event: "push",
      action: diffCommitsProcessed > 0 ? "processed" : "ignored",
      reason:
        diffCommitsProcessed > 0
          ? undefined
          : "no doc file changes and no diff commits",
      repo,
      diffs: {
        commitsProcessed: diffCommitsProcessed,
        commitsFailed: diffCommitsFailed,
        filesEmbedded: diffsEmbedded,
        filesSkipped: diffsSkipped,
        filesFailed: diffsFailed,
      },
    });
  }

  let embedded = 0;
  let failed = 0;

  // Process added/modified doc files
  for (const path of addedOrModified) {
    try {
      const { content, bytes, sha } = await fetchFileContent(repo, path, await githubReadToken(env));

      // The cron compares the stored value with the tree's blob SHA, so anything
      // else here gets the doc embedded again (issue #417). Enabled ownership
      // needs the hash of the decoded text, which `prepareSparseSource` checks, or
      // of the source bytes when the text stands in for bytes that are not UTF-8.
      const enabled = docSparseEnabled(env);
      const invalidUtf8 = enabled && !isValidUtf8(bytes);
      const blobSha = enabled ? await gitBlobSha(invalidUtf8 ? bytes : content) : sha;
      const result = await processAndUpsertDoc(env, storeStub, repo, path, content, blobSha, invalidUtf8);

      if (result.embedded) embedded++;
      if (result.failed) failed++;
    } catch (err) {
      console.error(
        `Webhook: failed to process doc ${repo}/${path}:`,
        err instanceof Error ? err.message : String(err),
      );
      failed++;
    }
  }

  // Delete removed doc files from Vectorize, D1 FTS5, and the structured store.
  // Each surface is torn down independently, matching the cron reap in
  // `pollDocs`. Previously one outer try wrapped the whole item: a Vectorize
  // failure jumped straight to the catch, so the store row (and the FTS5 row
  // with it) stayed behind and the deleted doc kept surfacing in search — the
  // D1 rows are the ones users actually retrieve (issue #206).
  //
  // No graph-edge teardown here, same as the cron reap: every `doc_edges`
  // endpoint is a wiki vector ID (`indexWikiEdges`) or an issue / PR vector ID
  // (`indexIssueEdges`, issue #305), and both writers compute their dst IDs from
  // those same schemes, so a doc vector ID is never an edge endpoint. Add the
  // teardown if that invariant changes (issue #203).
  //
  // No per-run cap either: a push payload names its own removals, so this loop
  // is bounded by the event rather than by the accumulated backlog the cron reap
  // walks (issue #206).
  let deleted = 0;
  for (const path of removed) {
    const dvid = await docVectorId(repo, path);
    let allSurfacesTornDown = true;

    for (const [surface, run] of [
      ["vector", () => env.VECTORIZE.deleteByIds([dvid])],
      ["FTS5 row", () => deleteFtsRow(env.DB_FTS, dvid)],
      [
        "store record",
        async () => {
          const response = await storeStub.fetch(
            new Request(
              `http://store/doc?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`,
              { method: "DELETE" },
            ),
          );
          if (!response.ok) throw new Error(`Store deletion failed (status ${response.status})`);
        },
      ],
    ] as Array<[string, () => Promise<unknown>]>) {
      // The store record goes last and only when every other surface is gone.
      // Keeping it leaves the doc on the cron reap's candidate list, which
      // retries the surfaces this push could not tear down (issue #282).
      if (surface === "store record" && !allSurfacesTornDown) continue;
      try {
        await run();
      } catch (err) {
        allSurfacesTornDown = false;
        console.error(
          `Webhook: failed to delete ${surface} for doc ${repo}/${path}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // `deleted` counts docs whose three surfaces all came down, so
    // `removed - deleted` is the partial-teardown count. The cron reap's
    // counter instead counts *attempts*, because there it is a budget counter
    // that also gates the ETag hold. There is no budget here, so counting
    // attempts would only restate `removed` — already in the same response —
    // and would hide partial failures from the delivery-log body, the cheapest
    // place an operator sees them.
    if (allSurfacesTornDown) deleted++;
  }

  return jsonResponse(202, {
    received: true,
    event: "push",
    action: "processed",
    repo,
    docs: {
      addedOrModified: addedOrModified.size,
      removed: removed.size,
      embedded,
      deleted,
      failed,
    },
    diffs: {
      commitsProcessed: diffCommitsProcessed,
      commitsFailed: diffCommitsFailed,
      filesEmbedded: diffsEmbedded,
      filesSkipped: diffsSkipped,
      filesFailed: diffsFailed,
    },
  });
}

// ── Comment / review handlers ───────────────────────────────

/**
 * Handle `issue_comment.*` webhook events (fires for both issues and PRs).
 *
 * For deleted: remove through `deleteItem`.
 * For created / edited: ingest via the shared comment pipeline.
 */
async function handleIssueCommentEvent(
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const action = payload.action as string;
  const repo = (payload.repository as { full_name: string }).full_name;
  const raw = payload.comment as Record<string, unknown>;
  const parent = payload.issue as Record<string, unknown>;

  const commentId = raw.id as number;
  const parentNumber = parent.number as number;

  if (action === "deleted") {
    const vid = await issueCommentVectorId(repo, commentId);
    const failure = await deleteItem(env, storeStub, {
      event: "issue_comment",
      action,
      label: `comment ${repo}#${commentId}`,
      vectorId: vid,
      storePath: `comment?repo=${encodeURIComponent(repo)}&comment_id=${commentId}`,
    });
    if (failure) return failure;
    return jsonResponse(202, {
      received: true,
      event: "issue_comment",
      action,
      repo,
      number: parentNumber,
      commentId,
      result: "deleted",
    });
  }

  const comment: GitHubCommentData = {
    id: commentId,
    body: (raw.body as string | null) ?? null,
    user: (raw.user as { login: string } | null) ?? null,
    created_at: raw.created_at as string,
    updated_at: raw.updated_at as string,
  };

  const result = await ingestIssueComment(env, storeStub, repo, parentNumber, comment);

  return jsonResponse(202, {
    received: true,
    event: "issue_comment",
    action,
    repo,
    number: parentNumber,
    commentId,
    result: {
      embedded: result.embedded,
      skippedUnchanged: result.skippedUnchanged,
      filtered: result.filtered,
      failed: result.failed,
    },
  });
}

/**
 * Handle `pull_request_review.*` webhook events.
 *
 * For dismissed: remove the review through `deleteItem` (the
 * dismissed body is no longer useful judgment history).
 * For submitted / edited: ingest via the shared review pipeline.
 */
async function handlePRReviewEvent(
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const action = payload.action as string;
  const repo = (payload.repository as { full_name: string }).full_name;
  const raw = payload.review as Record<string, unknown>;
  const parent = payload.pull_request as Record<string, unknown>;

  const reviewId = raw.id as number;
  const parentNumber = parent.number as number;

  if (action === "dismissed") {
    const vid = await prReviewVectorId(repo, reviewId);
    const failure = await deleteItem(env, storeStub, {
      event: "pull_request_review",
      action,
      label: `review ${repo}#${reviewId}`,
      vectorId: vid,
      storePath: `review?repo=${encodeURIComponent(repo)}&review_id=${reviewId}`,
    });
    if (failure) return failure;
    return jsonResponse(202, {
      received: true,
      event: "pull_request_review",
      action,
      repo,
      number: parentNumber,
      reviewId,
      result: "deleted",
    });
  }

  const review: GitHubPRReviewData = {
    id: reviewId,
    body: (raw.body as string | null) ?? null,
    user: (raw.user as { login: string } | null) ?? null,
    state: (raw.state as string) ?? "",
    submitted_at: (raw.submitted_at as string | null) ?? null,
  };

  const result = await ingestPRReview(env, storeStub, repo, parentNumber, review);

  return jsonResponse(202, {
    received: true,
    event: "pull_request_review",
    action,
    repo,
    number: parentNumber,
    reviewId,
    result: {
      embedded: result.embedded,
      skippedUnchanged: result.skippedUnchanged,
      filtered: result.filtered,
      failed: result.failed,
    },
  });
}

/**
 * Handle `pull_request_review_comment.*` webhook events (inline diff comments).
 *
 * For deleted: remove through `deleteItem`.
 * For created / edited: ingest via the shared review-comment pipeline.
 */
async function handlePRReviewCommentEvent(
  payload: Record<string, unknown>,
  env: Env,
  storeStub: DurableObjectStub,
): Promise<Response> {
  const action = payload.action as string;
  const repo = (payload.repository as { full_name: string }).full_name;
  const raw = payload.comment as Record<string, unknown>;
  const parent = payload.pull_request as Record<string, unknown>;

  const commentId = raw.id as number;
  const parentNumber = parent.number as number;

  if (action === "deleted") {
    const vid = await prReviewCommentVectorId(repo, commentId);
    const failure = await deleteItem(env, storeStub, {
      event: "pull_request_review_comment",
      action,
      label: `review comment ${repo}#${commentId}`,
      vectorId: vid,
      storePath: `review-comment?repo=${encodeURIComponent(repo)}&comment_id=${commentId}`,
    });
    if (failure) return failure;
    return jsonResponse(202, {
      received: true,
      event: "pull_request_review_comment",
      action,
      repo,
      number: parentNumber,
      commentId,
      result: "deleted",
    });
  }

  const comment: GitHubPRReviewCommentData = {
    id: commentId,
    body: (raw.body as string | null) ?? null,
    user: (raw.user as { login: string } | null) ?? null,
    path: (raw.path as string | null) ?? null,
    line: (raw.line as number | null) ?? null,
    original_line: (raw.original_line as number | null) ?? null,
    commit_id: (raw.commit_id as string | null) ?? null,
    created_at: raw.created_at as string,
    updated_at: raw.updated_at as string,
  };

  const result = await ingestPRReviewComment(env, storeStub, repo, parentNumber, comment);

  return jsonResponse(202, {
    received: true,
    event: "pull_request_review_comment",
    action,
    repo,
    number: parentNumber,
    commentId,
    result: {
      embedded: result.embedded,
      skippedUnchanged: result.skippedUnchanged,
      filtered: result.filtered,
      failed: result.failed,
    },
  });
}
