import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { IssueStore } from "./store.js";
import type { DiffRecord, DocRecord } from "./types.js";
import { decodeScanCursor, runScan, type ScanOutcome, type ScanParams, type ScanResult } from "./scan.js";

/**
 * Scan mode against a real IssueStore (#194).
 *
 * The fixture mirrors the shape that broke in production: a repo whose diff
 * rows run from January to the end of July, with a dense tail at the newest
 * end. Any implementation that fetches the newest `limit` rows and *then*
 * applies `until` returns zero for every window below that tail, however many
 * rows the window holds. The three windows measured on the live index
 * (Liplus-Project/liplus-language, type=diff) are pinned here.
 */

const REPO = "o/liplus-language";

function diff(commitDate: string, sha: string, file: string): DiffRecord {
  return {
    repo: REPO,
    commitSha: sha,
    filePath: file,
    fileStatus: "modified",
    commitDate,
    commitAuthor: "someone",
    blobShaBefore: null,
    blobShaAfter: null,
    indexedAt: commitDate,
  };
}

/**
 * 150 rows in the newest tail (2026-07-30) — more than the 100-row per-endpoint
 * cap on their own — plus the rows the issue names by SHA, plus one row per
 * month for the long window.
 */
function seed(s: IssueStore): void {
  for (let i = 0; i < 150; i++) {
    const hour = String(i % 24).padStart(2, "0");
    const minute = String(Math.floor(i / 24) * 10).padStart(2, "0");
    s.upsertDiff(diff(`2026-07-30T${hour}:${minute}:00Z`, `tail${i}`, `tail/${i}.md`));
  }

  // Inside 2026-07-08 .. 2026-07-22: one file on 9044cb6, three on ae78c99.
  s.upsertDiff(diff("2026-07-15T02:00:00Z", "9044cb6", "rules/a.md"));
  for (const file of ["rules/b.md", "rules/c.md", "docs/d.md"]) {
    s.upsertDiff(diff("2026-07-19T09:30:00Z", "ae78c99", file));
  }

  // Inside 2026-07-29T00:00 .. 12:00: exactly four rows.
  for (let i = 0; i < 4; i++) {
    s.upsertDiff(diff(`2026-07-29T0${i}:15:00Z`, `mid${i}`, `mid/${i}.md`));
  }

  // One row a month, 2026-01-22 .. 2026-06-22, for the long window.
  for (let m = 1; m <= 6; m++) {
    const month = String(m).padStart(2, "0");
    s.upsertDiff(diff(`2026-${month}-22T00:00:00Z`, `m${month}`, `hist/${month}.md`));
  }
}

/** The time a page's next_cursor stands at; null when there is no next page. */
const nextTime = (out: ScanOutcome) => (out.nextCursor === null ? null : decodeScanCursor(out.nextCursor)!.position.time);

/** The page after `out`, read with otherwise the same parameters. */
const pageAfter = (store: Parameters<typeof runScan>[0], params: ScanParams, out: ScanOutcome) =>
  runScan(store, { ...params, cursor: decodeScanCursor(out.nextCursor!)! });

async function seeded(name: string) {
  const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName(name));
  await runInDurableObject(stub, (s: IssueStore) => seed(s));
  return stub;
}

describe("scan mode: since/until window (#194)", () => {
  it("reaches a wide old window (was: 0 results, index held 1,200+ rows)", async () => {
    const store = await seeded("scan-wide-old");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 10,
      sort: "updated_desc",
      since: "2026-01-01T00:00:00Z",
      until: "2026-07-28T00:00:00Z",
    });

    expect(out.rows.length).toBe(10);
    for (const row of out.rows) {
      expect(row.updated_at >= "2026-01-01T00:00:00Z").toBe(true);
      expect(row.updated_at < "2026-07-28T00:00:00Z").toBe(true);
    }
    // Newest first, and the newest row in the window is the ae78c99 batch.
    expect(out.rows[0].commit_sha).toBe("ae78c99");
    // The window holds 10 rows total; a full page is not proof of more, but
    // this window holds exactly topK, so nothing is withheld.
    expect(out.truncated).toBe(false);
  });

  it("reaches a narrow old window and returns exactly its rows", async () => {
    const store = await seeded("scan-narrow-old");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 10,
      sort: "updated_desc",
      since: "2026-07-08T00:00:00Z",
      until: "2026-07-22T00:00:00Z",
    });

    expect(out.rows.map((r) => r.commit_sha)).toEqual([
      "ae78c99",
      "ae78c99",
      "ae78c99",
      "9044cb6",
    ]);
    expect(out.truncated).toBe(false);
  });

  it("keeps the newest-side window working (the case that never broke)", async () => {
    const store = await seeded("scan-recent");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 10,
      sort: "updated_desc",
      since: "2026-07-29T00:00:00Z",
      until: "2026-07-29T12:00:00Z",
    });

    expect(out.rows).toHaveLength(4);
    expect(out.rows.map((r) => r.commit_sha)).toEqual(["mid3", "mid2", "mid1", "mid0"]);
    expect(out.truncated).toBe(false);
  });
});

describe("scan mode: truncation is distinguishable from an empty window (#194)", () => {
  it("flags truncated when the store cap ends the read", async () => {
    const store = await seeded("scan-truncated-cap");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 20, // storeLimit = 100, and the tail alone holds 150 rows
      sort: "updated_desc",
      since: "2026-01-01T00:00:00Z",
      until: "2026-08-01T00:00:00Z",
    });

    expect(out.rows).toHaveLength(20);
    expect(out.truncated).toBe(true);
  });

  it("flags truncated when the merged set is longer than the page", async () => {
    const store = await seeded("scan-truncated-page");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 3,
      sort: "updated_desc",
      since: "2026-01-01T00:00:00Z",
      until: "2026-07-28T00:00:00Z",
    });

    expect(out.rows).toHaveLength(3);
    expect(out.truncated).toBe(true);
  });

  it("reports an empty window as not truncated", async () => {
    const store = await seeded("scan-empty-window");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 10,
      sort: "updated_desc",
      since: "2026-03-01T00:00:00Z",
      until: "2026-03-20T00:00:00Z",
    });

    expect(out.rows).toHaveLength(0);
    expect(out.truncated).toBe(false);
  });

  it("walks backwards page by page using next_cursor", async () => {
    const store = await seeded("scan-walk-back");
    const window: ScanParams = {
      repo: REPO,
      type: "diff",
      topK: 4,
      sort: "updated_desc",
      since: "2026-01-01T00:00:00Z",
      until: "2026-07-28T00:00:00Z",
    };

    const first = await runScan(store, window);
    expect(first.truncated).toBe(true);
    expect(nextTime(first)).toBe(first.rows[first.rows.length - 1].updated_at);

    const second = await pageAfter(store, window, first);
    // The walk moves strictly backwards and does not repeat the boundary row.
    expect(second.rows[0].updated_at < first.rows[first.rows.length - 1].updated_at).toBe(true);
    expect(second.rows.map((r) => r.commit_sha)).toEqual(["m06", "m05", "m04", "m03"]);
  });
});

describe("scan mode: entity folding (#374)", () => {
  const T0 = Date.parse("2026-09-01T00:00:00Z");
  /** Minute `n` of the fixture; a higher number is newer. */
  const at = (n: number) => new Date(T0 + n * 60_000).toISOString();
  const issue = (number: number, updatedAt: string, state: "open" | "closed" = "open", createdAt = updatedAt) => ({
    repo: REPO, number, type: "issue" as const, state, title: `issue ${number}`, labels: ["bug"], milestone: "m1",
    assignees: ["alice"], bodyHash: "h", createdAt, updatedAt,
  });
  const comment = (commentId: number, number: number, updatedAt: string) => ({
    repo: REPO, commentId, number, author: "bob", bodyHash: "h", createdAt: updatedAt, updatedAt,
  });
  const review = (reviewId: number, number: number, updatedAt: string) => ({
    repo: REPO, reviewId, number, author: "bob", state: "APPROVED" as const, bodyHash: "h", submittedAt: updatedAt, updatedAt,
  });
  async function storeWith(name: string, fill: (s: IssueStore) => void) {
    const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName(name));
    await runInDurableObject(stub, (s: IssueStore) => fill(s));
    return stub;
  }
  const base: ScanParams = { repo: REPO, topK: 10, sort: "updated_desc", since: at(0), until: at(10_000) };

  /** Rows a page accounts for, folded ones included. */
  const rowsIn = (out: ScanOutcome) => out.rows.reduce((n, r) => n + (r.same_entity?.count ?? 1), 0);

  type Identified = Pick<ScanResult, "type" | "repo" | "number" | "comment_id" | "review_id" | "commit_sha" | "tag_name" | "file_path" | "doc_path" | "wiki_path">;
  const eventId = (r: Identified) => `${r.type} ${r.comment_id ?? r.review_id ?? r.commit_sha ?? r.tag_name}`;
  /** Tells every stored row apart, across repositories and files of one commit too. */
  const fullId = (r: Identified) =>
    [r.type, r.repo, r.comment_id ?? r.review_id ?? r.tag_name ?? r.doc_path ?? r.wiki_path ?? (r.type === "diff" ? r.commit_sha : r.number), r.type === "diff" ? r.file_path : ""].join(" ");

  /** Follow next_cursor to the end of the window; `seen` holds every row, folded or not. */
  async function walk(store: Parameters<typeof runScan>[0], topK: number, params: ScanParams = base, id = eventId) {
    const seen = new Set<string>();
    const pages: ScanOutcome[] = [];
    let cursor: string | null | undefined;
    while (cursor !== null) {
      const out: ScanOutcome = await runScan(store, { ...params, topK, cursor: cursor ? decodeScanCursor(cursor)! : undefined });
      expect(out.rows.length).toBeLessThanOrEqual(topK);
      expect(rowsIn(out)).toBeLessThanOrEqual(Math.min(topK * 5, 100));
      expect(out.incomplete).toBe(false);
      expect(out.truncated).toBe(out.nextCursor !== null);
      for (const row of out.rows) for (const r of [row, ...(row.same_entity?.others ?? [])]) seen.add(id(r));
      expect(out.nextCursor).not.toBe(cursor);
      cursor = out.nextCursor;
      expect(pages.push(out)).toBeLessThan(400);
    }
    return { seen, pages };
  }

  it("folds an issue and its comments, keeping the newest row's own fields", async () => {
    const store = await storeWith("scan-fold-thread", (s) => {
      s.upsertIssue(issue(1, at(30)));
      s.upsertIssueComment(comment(11, 1, at(20)));
      s.upsertIssueComment(comment(12, 1, at(10)));
      s.upsertIssue(issue(2, at(5)));
    });
    const out = await runScan(store, base);

    expect(out.rows).toHaveLength(2);
    expect(out.rows[0]).toEqual({
      type: "issue", repo: REPO, number: 1, title: "issue 1", state: "open", labels: ["bug"], milestone: "m1",
      assignees: ["alice"], url: `https://github.com/${REPO}/issues/1`, updated_at: at(30), created_at: at(30),
      same_entity: {
        count: 3,
        others: [11, 12].map((id) => ({
          type: "issue_comment", repo: REPO, number: 1, comment_id: id, updated_at: at(id === 11 ? 20 : 10),
          url: `https://github.com/${REPO}/issues/1#issuecomment-${id}`,
        })),
      },
    });
    expect(out.rows[1]).not.toHaveProperty("same_entity");
    expect([out.truncated, nextTime(out)]).toEqual([false, null]);
  });

  it("marks recency across a file's doc row and its diffs", async () => {
    const store = await storeWith("scan-fold-file", (s) => {
      s.upsertDiff(diff(at(30), "new", "docs/a.md"));
      s.upsertDoc({ repo: REPO, path: "docs/a.md", blobSha: "b", updatedAt: at(20) });
      s.upsertDiff(diff(at(10), "old", "docs/a.md"));
      s.upsertDiff(diff(at(10), "old", "docs/b.md"));
    });
    const out = await runScan(store, base);

    expect(out.rows.map((r) => [r.file_path, r.commit_sha, r.recency])).toEqual([
      ["docs/a.md", "new", "latest"],
      ["docs/b.md", "old", undefined],
    ]);
    expect(out.rows[0].same_entity).toMatchObject({
      count: 3,
      others: [
        { type: "doc", doc_path: "docs/a.md", recency: "superseded" },
        { type: "diff", file_path: "docs/a.md", commit_sha: "old", recency: "superseded" },
      ],
    });
  });

  it("does not fold releases or wiki pages", async () => {
    const store = await storeWith("scan-fold-none", (s) => {
      for (const n of [1, 2]) {
        s.upsertRelease({ repo: REPO, tagName: `v${n}`, name: "same", body: "", prerelease: false, bodyHash: "h", publishedAt: at(n), createdAt: at(n) });
        s.upsertWikiDoc({ repo: REPO, pageName: `Page-${n}`, extension: "md", contentHash: "h", updatedAt: at(n + 2) });
      }
    });
    const out = await runScan(store, base);
    expect(out.rows.map((r) => r.wiki_path ?? r.tag_name)).toEqual(["Page-2", "Page-1", "v2", "v1"]);
  });

  it("counts top_k in entities and pages from the last representative, not a folded row", async () => {
    const store = await storeWith("scan-fold-topk", (s) => {
      s.upsertIssue(issue(1, at(50)));
      s.upsertIssueComment(comment(11, 1, at(49)));
      s.upsertIssue(issue(2, at(40)));
      s.upsertIssueComment(comment(21, 2, at(10))); // older than issue 3, which this page leaves out
      s.upsertIssue(issue(3, at(30)));
    });
    const out = await runScan(store, { ...base, topK: 2 });
    expect(out.rows.map((r) => r.number)).toEqual([1, 2]);
    expect([out.truncated, nextTime(out)]).toEqual([true, at(40)]);

    const next = await pageAfter(store, { ...base, topK: 2 }, out);
    // Issue 2 comes back through its older comment: a repeat, not a loss.
    expect(next.rows.map((r) => [r.type, r.number])).toEqual([["issue", 3], ["issue_comment", 2]]);
    expect([next.truncated, nextTime(next)]).toEqual([false, null]);
  });

  it("holds the page above the newest point where a surface stopped at its cap", async () => {
    // topK 1 reads 5 rows a surface: comments stop at minute 96, diffs at minute 66.
    const store = await storeWith("scan-floor", (s) => {
      for (let i = 0; i < 7; i++) {
        s.upsertIssueComment(comment(100 + i, 1, at(100 - i)));
        s.upsertDiff(diff(at(70 - i), `sha${i}`, "src/a.ts"));
      }
      s.upsertIssue(issue(2, at(80)));
    });
    const out = await runScan(store, { ...base, topK: 1 });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].same_entity?.count).toBe(5);
    // The rest was read but lies below the floor, so it does not count as a second entity.
    expect([out.truncated, nextTime(out)]).toEqual([true, at(96)]);

    // The floor holds when a filter drops the capped surfaces' own rows.
    const labelled = await runScan(store, { ...base, topK: 1, labels: ["bug"] });
    expect(labelled.rows).toEqual([]);
    expect([labelled.truncated, nextTime(labelled)]).toEqual([true, at(96)]);
  });

  it("gives next_cursor for a page that filters emptied", async () => {
    const store = await storeWith("scan-empty-page", (s) => {
      for (const n of [100, 99, 98, 97, 95, 94]) s.upsertIssue(issue(n, at(n), "closed"));
      s.upsertIssue(issue(10, at(10)));
      // The fifth and last row read, dropped by type: the read still got as far as this.
      s.upsertIssue({ ...issue(96, at(96)), type: "pull_request" as const });
    });
    const params: ScanParams = { ...base, type: "issue", state: "open", topK: 1 };
    const first = await runScan(store, params);
    expect(first.rows).toEqual([]);
    expect([first.truncated, nextTime(first)]).toEqual([true, at(96)]);
    const second = await pageAfter(store, params, first);
    expect(second.rows.map((r) => r.number)).toEqual([10]);
    expect([second.truncated, nextTime(second)]).toEqual([false, null]);
  });

  it("folds under created_desc without a floor or next_cursor", async () => {
    const store = await storeWith("scan-fold-created", (s) => {
      for (let i = 0; i < 6; i++) s.upsertIssueComment(comment(100 + i, 1, at(100 - i)));
      // Updated before the comments' floor, created after them all.
      s.upsertIssue(issue(2, at(10), "open", at(200)));
    });
    const params: ScanParams = { ...base, sort: "created_desc", topK: 1 };
    const cut = await runScan(store, params);
    expect(cut.rows.map((r) => r.number)).toEqual([2]);
    expect([cut.truncated, nextTime(cut)]).toEqual([true, null]);

    const capped = await runScan(store, { ...params, type: "issue_comment" });
    expect(capped.rows[0].same_entity?.count).toBe(5);
    expect([capped.truncated, nextTime(capped)]).toEqual([true, null]);
  });

  it.each([1, 2, 3, 20])("reaches every row of the window by following next_cursor (top_k %i)", async (topK) => {
    // The comments hold twice the rows one read takes and fold into two issues. The
    // diffs start just below the first read of them, between comments still unread,
    // and are more entities than a page: a page that took them in would skip comments.
    const cap = Math.min(topK * 5, 100);
    const comments = 2 * cap + 10;
    const expected = new Set<string>();
    const store = await storeWith(`scan-walk-${topK}`, (s) => {
      for (let i = 0; i < comments; i++) {
        s.upsertIssueComment(comment(1000 + i, 1 + (i % 2), at(1000 - i * 2)));
        expected.add(`issue_comment ${1000 + i}`);
      }
      for (let i = 0; i < topK + 8; i++) {
        s.upsertDiff(diff(at(1000 - 2 * cap - 5 - i * 4), `sha${i}`, `src/${i % (topK + 5)}.ts`));
        expected.add(`diff sha${i}`);
      }
      s.upsertRelease({ repo: REPO, tagName: "v1", name: "v1", body: "", prerelease: false, bodyHash: "h", publishedAt: at(1), createdAt: at(1) });
      expected.add("release v1");
    });

    const { seen, pages } = await walk(store, topK);
    expect(pages.length).toBeGreaterThan(1);
    expect([...expected].filter((e) => !seen.has(e))).toEqual([]);
    expect(seen.size).toBe(expected.size);
  });

  /** Newest `n` rows alternating between a comment on issue 1 and a review on PR 2. */
  const alternate = (s: IssueStore, n: number, time: (i: number) => string) => {
    for (let i = 0; i < n; i++) {
      if (i % 2 === 0) s.upsertIssueComment(comment(1000 + i, 1, time(i)));
      else s.upsertPRReview(review(1000 + i, 2, time(i)));
    }
  };

  it("folds at most min(top_k * 5, 100) rows a page, even if that leaves fewer entities than top_k", async () => {
    // 10 rows on each of two surfaces: neither reaches its own cap of 15.
    const store = await storeWith("scan-pool", (s) => {
      alternate(s, 20, (i) => at(100 - i));
      s.upsertDiff(diff(at(10), "old", "src/a.ts"));
    });
    const first = await runScan(store, { ...base, topK: 3 });
    expect(first.rows.map((r) => r.number)).toEqual([1, 2]);
    expect(rowsIn(first)).toBe(15);
    expect([first.truncated, nextTime(first)]).toEqual([true, at(86)]);

    const second = await pageAfter(store, { ...base, topK: 3 }, first);
    expect(second.rows.map((r) => r.type)).toEqual(["pr_review", "issue_comment", "diff"]);
    expect(rowsIn(second)).toBe(6);
    expect([second.truncated, nextTime(second)]).toEqual([false, null]);
  });

  it("cuts the pool between rows that share a time and goes on with the rest of them", async () => {
    // Rows 14 to 17 share one time; the pool of 15 stops at the second of them.
    const store = await storeWith("scan-pool-tie", (s) => alternate(s, 18, (i) => at(i >= 13 && i <= 16 ? 50 : i === 17 ? 40 : 100 - i)));
    const first = await runScan(store, { ...base, topK: 3 });
    expect(rowsIn(first)).toBe(15);
    expect([first.truncated, nextTime(first)]).toEqual([true, at(50)]);
    const second = await pageAfter(store, { ...base, topK: 3 }, first);
    expect(rowsIn(second)).toBe(3);
    expect([second.truncated, nextTime(second)]).toEqual([false, null]);
    expect((await walk(store, 3)).seen.size).toBe(18);
  });

  it("stops the page at the newer of the pool's end and a surface's floor", async () => {
    // Comments are capped with their floor at minute 72; the reviews between them end the pool sooner.
    const pool = await runScan(await storeWith("scan-pool-newer", (s) => {
      for (let i = 0; i < 20; i++) s.upsertIssueComment(comment(1000 + i, 1, at(100 - i * 2)));
      for (let i = 0; i < 10; i++) s.upsertPRReview(review(2000 + i, 2, at(99 - i * 2)));
    }), { ...base, topK: 3 });
    expect(rowsIn(pool)).toBe(15);
    expect([pool.truncated, nextTime(pool)]).toEqual([true, at(86)]);

    // Issues are capped with their floor at minute 186 and dropped by state; what is left still overfills the pool.
    const surface = await runScan(await storeWith("scan-floor-newer", (s) => {
      for (let i = 0; i < 16; i++) s.upsertIssue(issue(100 + i, at(200 - i)));
      for (let i = 0; i < 10; i++) {
        s.upsertIssueComment(comment(1000 + i, 1, at(100 - i)));
        s.upsertDiff(diff(at(80 - i), `sha${i}`, "src/a.ts"));
      }
    }), { ...base, topK: 3, state: "active" });
    expect(surface.rows).toEqual([]);
    expect([surface.truncated, nextTime(surface)]).toEqual([true, at(186)]);
  });

  it("cuts the pool by creation time under created_desc", async () => {
    // Creation order is the reverse of update order.
    const store = await storeWith("scan-pool-created", (s) => {
      for (let i = 0; i < 10; i++) {
        s.upsertIssueComment({ ...comment(1000 + i, 1, at(100 - i)), createdAt: at(200 + i) });
        s.upsertPRReview({ ...review(2000 + i, 2, at(80 - i)), submittedAt: at(300 + i) });
      }
    });
    const out = await runScan(store, { ...base, sort: "created_desc", topK: 3 });
    expect(out.rows.map((r) => [r.number, r.created_at, r.same_entity?.count])).toEqual([[2, at(309), 10], [1, at(209), 5]]);
    expect([out.truncated, nextTime(out)]).toEqual([true, null]);
  });

  it.each([3, 20])("reaches every row when the pool, not a surface, ends each page (top_k %i)", async (topK) => {
    // Each surface holds one row fewer than its cap; together they need several pages.
    const cap = Math.min(topK * 5, 100);
    const expected = new Set<string>();
    const store = await storeWith(`scan-pool-walk-${topK}`, (s) => {
      for (let i = 0; i < cap - 1; i++) {
        const time = (offset: number) => at(5000 - i * 3 - offset);
        s.upsertIssueComment(comment(1000 + i, 1, time(0)));
        s.upsertPRReview(review(2000 + i, 2, time(1)));
        s.upsertDiff(diff(time(2), `sha${i}`, "src/a.ts"));
        for (const e of [`issue_comment ${1000 + i}`, `pr_review ${2000 + i}`, `diff sha${i}`]) expected.add(e);
      }
    });
    const { seen, pages } = await walk(store, topK);
    expect(pages.map(rowsIn)).toEqual([cap, cap, cap - 3]);
    expect([...expected].filter((e) => !seen.has(e))).toEqual([]);
    expect(seen.size).toBe(expected.size);
  });

  /**
   * More rows than one read takes on several surfaces, all at one time, in two
   * repositories. Ids 1..n sort differently as numbers and as text, and so do
   * the paths in UTF-8 bytes, in UTF-16 units and in a locale.
   */
  const PATHS = ["B.ts", "_.ts", "a.ts", "\uFF5E.ts", "\u{1F600}.ts"];
  function seedTied(s: IssueStore, expected: Set<string>, topK: number) {
    // Just over what one read takes (min(top_k * 5, 100)): a small top_k walks many pages.
    const count = Math.min(topK * 5, 100) + 15;
    const time = "2026-09-01T02:00:00Z";
    for (const repo of [REPO, "o/other"]) {
      for (let i = 1; i <= count; i++) {
        // Every third comment folds into issue 1, the others are entities of their own.
        s.upsertIssueComment({ ...comment(i, i % 3 === 0 ? 1 : 1000 + i, time), repo });
        expected.add(fullId({ type: "issue_comment", repo, number: 0, comment_id: i }));
      }
    }
    for (let i = 1; i <= count; i++) {
      s.upsertPRReview(review(i, 2000 + i, time));
      // Enough of each kind of path that a page ends among them at any top_k.
      const path = `${PATHS[i % PATHS.length]}/${i}`;
      s.upsertDiff(diff(time, "one-commit", path));
      expected.add(fullId({ type: "pr_review", repo: REPO, number: 0, review_id: i }));
      expected.add(fullId({ type: "diff", repo: REPO, number: 0, commit_sha: "one-commit", file_path: path }));
    }
    for (const n of [9, 10, 100]) {
      s.upsertIssue(issue(n, time));
      s.upsertRelease({ repo: REPO, tagName: `v${n}`, name: "", body: "", prerelease: false, bodyHash: "h", publishedAt: time, createdAt: time });
      s.upsertWikiDoc({ repo: REPO, pageName: `P${n}`, extension: "md", contentHash: "h", updatedAt: time });
      s.upsertPRReviewComment({ ...comment(n, 3000 + n, time), filePath: "a.ts", line: 1, commitId: "c" });
      expected.add(fullId({ type: "issue", repo: REPO, number: n }));
      expected.add(fullId({ type: "release", repo: REPO, number: 0, tag_name: `v${n}` }));
      expected.add(fullId({ type: "wiki_doc", repo: REPO, number: 0, wiki_path: `P${n}` }));
      expected.add(fullId({ type: "pr_review_comment", repo: REPO, number: 0, comment_id: n }));
    }
    for (const path of PATHS) {
      s.upsertDoc({ repo: REPO, path, blobSha: "b", updatedAt: time });
      expected.add(fullId({ type: "doc", repo: REPO, number: 0, doc_path: path }));
    }
    // One row on either side of the shared time.
    s.upsertIssueComment(comment(5001, 5001, at(121)));
    s.upsertIssueComment(comment(5002, 5002, at(119)));
    for (const id of [5001, 5002]) expected.add(fullId({ type: "issue_comment", repo: REPO, number: 0, comment_id: id }));
  }

  it.each([2, 7, 20])("reaches every row when more rows than a page share one time on several surfaces (top_k %i, #380)", async (topK) => {
    const expected = new Set<string>();
    const store = await storeWith(`scan-tied-${topK}`, (s) => seedTied(s, expected, topK));
    const { seen, pages } = await walk(store, topK, { ...base, repo: undefined }, fullId);
    expect(pages.length).toBeGreaterThan(5);
    expect([...expected].filter((e) => !seen.has(e))).toEqual([]);
    expect(seen.size).toBe(expected.size);
  });

  it("orders keys of one time as the store does: numbers as numbers, text by its bytes (#380)", async () => {
    const store = await storeWith("scan-key-order", (s) => {
      for (const path of [...PATHS].reverse()) s.upsertDiff(diff(at(5), "c", path));
      for (const id of [100, 10, 9]) s.upsertIssueComment(comment(id, id, at(5)));
    });
    // Diffs are a surface before comments, whatever their keys.
    const out = await runScan(store, base);
    expect(out.rows.map((r) => r.file_path ?? r.comment_id)).toEqual([...PATHS, 9, 10, 100]);

    // Page by page, the store resumes where the merge stopped.
    const { pages } = await walk(store, 1, base, fullId);
    expect(pages.flatMap((p) => p.rows.map((r) => r.file_path ?? r.comment_id))).toEqual([...PATHS, 9, 10, 100]);
  });

  it("gives no cursor for a page a surface failed on, and reaches its rows when the call is repeated (#380)", async () => {
    const expected = new Set<string>();
    const stub = await storeWith("scan-failed-surface", (s) => {
      for (let i = 0; i < 12; i++) {
        s.upsertIssueComment(comment(100 + i, 100 + i, at(100 - i)));
        s.upsertDiff(diff(at(100 - i), `sha${i}`, `src/${i}.ts`));
        expected.add(`issue_comment ${100 + i}`).add(`diff sha${i}`);
      }
    });
    let failing = false;
    const store = {
      fetch: async (request: Request) =>
        failing && new URL(request.url).pathname === "/recent-diffs" ? new Response("down", { status: 503 }) : stub.fetch(request),
    };
    const params = { ...base, topK: 3 };
    const seen = new Set<string>();
    let cursor: string | null | undefined;
    for (let page = 0; cursor !== null; page++) {
      const input = { ...params, cursor: cursor ? decodeScanCursor(cursor)! : undefined };
      if (page === 1) {
        failing = true;
        const failed = await runScan(store, input);
        expect(failed.rows.length).toBeGreaterThan(0);
        expect(failed).toMatchObject({ incomplete: true, nextCursor: null });
        failing = false;
      }
      const out: ScanOutcome = await runScan(store, input);
      expect(out.incomplete).toBe(false);
      for (const r of out.rows) seen.add(eventId(r));
      cursor = out.nextCursor;
      expect(page).toBeLessThan(30);
    }
    expect([...expected].filter((e) => !seen.has(e))).toEqual([]);
  });
});

describe("scan mode: window bounds against fractional seconds (#380)", () => {
  const second = "2026-12-22T06:46:50";
  async function storeAround(name: string) {
    const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName(name));
    await runInDurableObject(stub, (s: IssueStore) => {
      const doc = (path: string, updatedAt: string) => s.upsertDoc({ repo: REPO, path, blobSha: "b", updatedAt });
      doc("before.md", "2026-12-22T06:46:49.999Z");
      doc("fraction.md", `${second}.364Z`);
      doc("zero.md", `${second}.000Z`);
      doc("after.md", "2026-12-22T06:46:51Z");
      s.upsertDiff(diff(`${second}Z`, "whole", "whole.ts"));
    });
    return stub;
  }
  const paths = (out: ScanOutcome) => out.rows.map((r) => r.doc_path ?? r.file_path).sort();
  const window = { repo: REPO, topK: 10, sort: "updated_desc" as const };

  it.each([
    ["whole seconds", `${second}Z`],
    ["a UTC offset", "2026-12-22T15:46:50+09:00"],
  ])("splits rows at a bound given in %s", async (name, bound) => {
    const store = await storeAround(`scan-bounds-${name}`);
    const below = await runScan(store, { ...window, since: "2026-12-22T06:46:00Z", until: bound });
    expect(paths(below)).toEqual(["before.md"]);
    expect(below.until).toBe(`${second}.000Z`);
    const from = await runScan(store, { ...window, since: bound, until: "2026-12-22T06:47:00Z" });
    expect(paths(from)).toEqual(["after.md", "fraction.md", "whole.ts", "zero.md"]);
    expect(from.since).toBe(`${second}.000Z`);
  });
});

describe("scan mode: default window", () => {
  it("anchors the default `since` to `until` when only `until` is given", async () => {
    const store = await seeded("scan-default-since");
    const out = await runScan(store, {
      repo: REPO,
      type: "diff",
      topK: 10,
      sort: "updated_desc",
      until: "2026-07-22T00:00:00Z",
    });

    // Default window = 7 days back from `until`, i.e. 2026-07-15 .. 2026-07-22.
    expect(out.since).toBe("2026-07-15T00:00:00.000Z");
    expect(out.rows.map((r) => r.commit_sha)).toEqual([
      "ae78c99",
      "ae78c99",
      "ae78c99",
      "9044cb6",
    ]);
  });
});

describe("scan mode: document path prefix", () => {
  it("pushes the prefix below the recency cap instead of starving matching docs", async () => {
    const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("scan-doc-path-prefix"));
    await runInDurableObject(stub, (s: IssueStore) => {
      for (let i = 0; i < 150; i++) {
        const outside: DocRecord = {
          repo: REPO,
          path: `docs/outside-${i}.md`,
          blobSha: `outside-${i}`,
          updatedAt: "2026-08-02T00:00:00Z",
        };
        s.upsertDoc(outside);
      }
      for (let i = 0; i < 3; i++) {
        const inside: DocRecord = {
          repo: REPO,
          path: `benchmarks/parity-v4/inside-${i}.md`,
          blobSha: `inside-${i}`,
          updatedAt: "2026-08-01T00:00:00Z",
        };
        s.upsertDoc(inside);
      }
    });

    const out = await runScan(stub, {
      repo: REPO,
      pathPrefix: "benchmarks/parity-v4/",
      type: "doc",
      topK: 10,
      sort: "updated_desc",
      since: "2026-08-01T00:00:00Z",
      until: "2026-08-03T00:00:00Z",
    });

    expect(out.rows).toHaveLength(3);
    expect(out.rows.every((row) => row.doc_path?.startsWith("benchmarks/parity-v4/"))).toBe(
      true,
    );
    expect(out.truncated).toBe(false);
  });
});


describe("scan mode: document and release links", () => {
  it("encodes #, ?, % and a space in a doc's link and leaves doc_path as stored", async () => {
    const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("scan-doc-link"));
    await runInDurableObject(stub, (s: IssueStore) => {
      s.upsertDoc({ repo: REPO, path: "docs/a b/50%20#1?.md", blobSha: "a", updatedAt: "2026-08-02T00:00:00Z" });
      s.upsertDoc({ repo: REPO, path: "docs/plain.md", blobSha: "b", updatedAt: "2026-08-01T00:00:00Z" });
    });

    const out = await runScan(stub, {
      repo: REPO, type: "doc", topK: 10, sort: "updated_desc",
      since: "2026-08-01T00:00:00Z", until: "2026-08-03T00:00:00Z",
    });

    expect(out.rows.map((row) => [row.doc_path, row.url])).toEqual([
      ["docs/a b/50%20#1?.md", `https://github.com/${REPO}/blob/main/docs/a%20b/50%2520%231%3F.md`],
      ["docs/plain.md", `https://github.com/${REPO}/blob/main/docs/plain.md`],
    ]);
  });

  it("encodes # and % in a release's link, keeping the tag's /", async () => {
    const stub = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("scan-release-link"));
    await runInDurableObject(stub, (s: IssueStore) => {
      const release = { repo: REPO, name: "n", body: "", prerelease: false, bodyHash: "h" };
      s.upsertRelease({ ...release, tagName: "rel/50%#1", publishedAt: "2026-08-02T00:00:00Z", createdAt: "2026-08-02T00:00:00Z" });
      s.upsertRelease({ ...release, tagName: "v1.0.0", publishedAt: "2026-08-01T00:00:00Z", createdAt: "2026-08-01T00:00:00Z" });
    });

    const out = await runScan(stub, {
      repo: REPO, type: "release", topK: 10, sort: "updated_desc",
      since: "2026-08-01T00:00:00Z", until: "2026-08-03T00:00:00Z",
    });

    expect(out.rows.map((row) => [row.tag_name, row.url])).toEqual([
      ["rel/50%#1", `https://github.com/${REPO}/releases/tag/rel/50%25%231`],
      ["v1.0.0", `https://github.com/${REPO}/releases/tag/v1.0.0`],
    ]);
  });
});

describe("scan mode: unmatched repo (#221)", () => {
  const params = {
    repo: REPO, type: "doc" as const, topK: 3, sort: "updated_desc" as const,
    since: "2026-08-01T00:00:00Z", until: "2026-08-02T00:00:00Z",
  };

  it("distinguishes a missing full slug and a short repo name from an empty window", async () => {
    const store = await seeded("scan-unmatched");
    for (const repo of ["missing/repo", "liplus-language"]) {
      const out = await runScan(store, { ...params, repo });
      expect(out.rows).toEqual([]);
      expect(out.filtersUnmatched).toEqual(["repo"]);
    }
    const out = await runScan(store, params);
    expect(out.rows).toEqual([]);
    expect(out.filtersUnmatched).toEqual([]);
  });

  const fixtures = [
    ["issues", "number,type,state,title,created_at,updated_at", "1,'issue','open','title','2020','2020'"],
    ["releases", "tag_name,created_at,published_at", "'v1','2020','2020'"],
    ["docs", "path,blob_sha,updated_at", "'a.md','sha','2020'"],
    ["wiki_docs", "page_name,updated_at", "'Home','2020'"],
    ["diffs", "commit_sha,file_path,commit_date,indexed_at", "'sha','a.md','2020','2020'"],
    ["issue_comments", "comment_id,number,created_at,updated_at", "1,1,'2020','2020'"],
    ["pr_reviews", "review_id,number,submitted_at,updated_at", "1,1,'2020','2020'"],
    ["pr_review_comments", "comment_id,number,created_at,updated_at", "1,1,'2020','2020'"],
  ];
  it.each(fixtures)("includes repo present only in %s", async (table, columns, values) => {
    const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName(`scan-probe-${table}`));
    await runInDurableObject(store, (_s: IssueStore, state) => {
      state.storage.sql.exec(`INSERT INTO ${table} (repo,${columns}) VALUES (?,${values})`, REPO);
    });
    const out = await runScan(store, { ...params, pathPrefix: "missing/" });
    expect(out.rows).toEqual([]);
    expect(out.filtersUnmatched).toEqual([]);
  });

  it("does not turn an unavailable structured source into absence", async () => {
    const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName("scan-probe-table-failure"));
    await runInDurableObject(store, (_s: IssueStore, state) => {
      state.storage.sql.exec("DROP TABLE pr_review_comments");
    });
    const res = await store.fetch(new Request(`http://store/scan-repo-exists?repo=${REPO}`));
    expect(res.ok).toBe(false);
    expect((await runScan(store, params)).filtersUnmatched).toEqual([]);
  });
});
