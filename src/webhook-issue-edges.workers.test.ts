import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { env, applyD1Migrations } from "cloudflare:test";
import type { Env } from "./types.js";

/**
 * Webhook wiring of the related-issue edges (issue #305): an `issues` delivery
 * whose body was embedded rebuilds the item's edges from `## Related Issues`, a
 * metadata-only delivery leaves them, and a `deleted` delivery tears down every
 * edge touching the item. The embed pipeline itself (Workers AI + Vectorize) has
 * no local emulation, so `processAndUpsertIssue` is replaced by a fake whose
 * `embedded` flag each test sets; the D1 edge table is real.
 */
const { processAndUpsertIssueMock } = vi.hoisted(() => ({ processAndUpsertIssueMock: vi.fn() }));
vi.mock("./github-ip.js", () => ({ isGitHubWebhookIP: async () => true }));
vi.mock("./pipeline.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pipeline.js")>()),
  processAndUpsertIssue: processAndUpsertIssueMock,
}));
const { handleWebhook } = await import("./webhook.js");
const { vectorId } = await import("./pipeline/vector-id.js");
const { indexIssueEdges } = await import("./graph.js");

beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
beforeEach(() => processAndUpsertIssueMock.mockReset());

const secret = "synthetic-signature-test";
const result = (embedded: boolean) => ({ embedded, skippedUnchanged: !embedded, metadataUpdated: false, failed: false });

async function delivery(repo: string, action: string, number: number, body: string | null) {
  const payload = JSON.stringify({
    action,
    repository: { full_name: repo },
    issue: {
      number, title: "t", body, state: "open", labels: [], milestone: null, assignees: [],
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
      html_url: `https://github.com/${repo}/issues/${number}`,
    },
  });
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))), (b) => b.toString(16).padStart(2, "0")).join("");
  const bindings = {
    GITHUB_WEBHOOK_SECRET: secret,
    DB_FTS: env.DB_FTS,
    VECTORIZE: { deleteByIds: async () => undefined },
    ISSUE_STORE: env.ISSUE_STORE,
  } as unknown as Env;
  return handleWebhook(
    new Request("https://synthetic.example/webhook", {
      method: "POST",
      body: payload,
      headers: { "X-GitHub-Event": "issues", "X-Hub-Signature-256": "sha256=" + sig },
    }),
    bindings,
  );
}

const kinds = async (repo: string, number: number) =>
  ((await env.DB_FTS.prepare("SELECT dst_slug, edge_kind FROM doc_edges WHERE src_vector_id = ? ORDER BY dst_slug")
    .bind(await vectorId(repo, number))
    .all<{ dst_slug: string; edge_kind: string }>()).results ?? []).map((r) => `${r.edge_kind} ${r.dst_slug}`);

describe("webhook: related-issue edges follow the issue body (#305)", () => {
  it("rebuilds edges on an embedded edit and leaves them on a metadata-only delivery", async () => {
    const repo = "synthetic/edges-edit";
    processAndUpsertIssueMock.mockResolvedValue(result(true));
    expect((await delivery(repo, "opened", 1, "## Related Issues\n- similar: #2\n- depends-on: #3")).status).toBe(202);
    expect(await kinds(repo, 1)).toEqual([`similar ${repo}#2`, `depends-on ${repo}#3`]);

    // Body unchanged (hash matched): nothing to rebuild from, edges stay.
    processAndUpsertIssueMock.mockResolvedValue(result(false));
    await delivery(repo, "labeled", 1, "## Related Issues\n- similar: #2\n- depends-on: #3");
    expect(await kinds(repo, 1)).toEqual([`similar ${repo}#2`, `depends-on ${repo}#3`]);

    // Body edited: the dropped line's edge is torn down, the changed line's kind follows.
    processAndUpsertIssueMock.mockResolvedValue(result(true));
    await delivery(repo, "edited", 1, "## Related Issues\n- supersedes: #3");
    expect(await kinds(repo, 1)).toEqual([`supersedes ${repo}#3`]);
  });

  it("tears down both directions on a deleted delivery", async () => {
    const repo = "synthetic/edges-delete";
    await indexIssueEdges(env.DB_FTS, repo, 1, "## Related Issues\n- similar: #2");
    await indexIssueEdges(env.DB_FTS, repo, 2, "## Related Issues\n- depends-on: #3");

    const res = await delivery(repo, "deleted", 2, null);
    expect(res.status).toBe(202);
    expect(((await res.json()) as { result: string }).result).toBe("deleted");
    expect(processAndUpsertIssueMock).not.toHaveBeenCalled();
    expect(await kinds(repo, 1)).toEqual([]);
    expect(await kinds(repo, 2)).toEqual([]);
  });
});
