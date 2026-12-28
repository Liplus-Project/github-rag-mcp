import { describe, it, expect } from "vitest";
import {
  RELATED_ISSUE_RELATIONS,
  extractIssueEdges,
  extractRelatedIssueEdges,
  issueSlug,
  parseCitedIssues,
  parseRelatedIssues,
} from "./graph.js";
import { vectorId } from "./pipeline/vector-id.js";

/**
 * `## Related Issues` extraction (issue #305): string matching only, the five
 * relation labels as the edge kind, issue / PR vector IDs on both ends.
 */
const REPO = "acme/widgets";

describe("parseRelatedIssues: the `## Related Issues` line format (#305)", () => {
  it("reads every relation label, same-repo and cross-repo targets", () => {
    const body = [
      "## 目的",
      "",
      "something",
      "",
      "## Related Issues",
      "",
      "- depends-on: Liplus-Project/liplus-language#2257 — Wiki への書き込み廃止（マージ済み）",
      "- previously-solved: #155 — Wiki 言及グラフと graph_expand の導入",
      "- similar: #203 — 削除時の辺の始末",
      "- failed-approach: #12 — tried X",
      "- supersedes: #9 — replaced",
    ].join("\r\n");

    expect(parseRelatedIssues(REPO, 305, body)).toEqual([
      { relation: "depends-on", repo: "Liplus-Project/liplus-language", number: 2257 },
      { relation: "previously-solved", repo: REPO, number: 155 },
      { relation: "similar", repo: REPO, number: 203 },
      { relation: "failed-approach", repo: REPO, number: 12 },
      { relation: "supersedes", repo: REPO, number: 9 },
    ]);
  });

  it("reads a target written as a GitHub issue or PR URL (#395)", () => {
    const body = [
      "## Related Issues",
      `- depends-on: https://github.com/${REPO}/issues/327 — same repository`,
      `- similar: https://github.com/${REPO.toUpperCase()}/issues/328 — other letter case`,
      "- previously-solved: https://github.com/Liplus-Project/pullcept/pull/780 — a PR",
      "- supersedes: https://github.com/Liplus-Project/pullcept/issues/7#issuecomment-123 — a comment on it",
      "- similar: https://github.com/Liplus-Project/pullcept/issues/8",
      `- similar: https://github.com/${REPO}/issues/305 — the source itself`,
      "- similar: https://github.com/Liplus-Project/pullcept/commit/123 — not an issue",
      "- similar: https://github.com/Liplus-Project/pullcept/issues — no number",
      "- similar: https://example.com/Liplus-Project/pullcept/issues/9 — another host",
      "- similar: http://github.com.example.com/a/b/issues/10 — another host",
    ].join("\n");
    expect(parseRelatedIssues(REPO, 305, body)).toEqual([
      { relation: "depends-on", repo: REPO, number: 327 },
      { relation: "similar", repo: REPO, number: 328 },
      { relation: "previously-solved", repo: "Liplus-Project/pullcept", number: 780 },
      { relation: "supersedes", repo: "Liplus-Project/pullcept", number: 7 },
      { relation: "similar", repo: "Liplus-Project/pullcept", number: 8 },
    ]);
  });

  it("covers exactly the five labels", () => {
    expect([...RELATED_ISSUE_RELATIONS].sort()).toEqual(
      ["depends-on", "failed-approach", "previously-solved", "similar", "supersedes"],
    );
  });

  it("ignores lines outside the section and stops at the next heading", () => {
    const body = [
      "- similar: #1 — before the section",
      "## Related Issues",
      "- similar: #2 — inside",
      "### Notes",
      "- similar: #3 — under a sub-heading, outside",
      "## Other",
      "- similar: #4 — after",
    ].join("\n");
    expect(parseRelatedIssues(REPO, 100, body).map((r) => r.number)).toEqual([2]);
  });

  it("skips fenced code blocks, so a quoted example is not a relation", () => {
    const body = [
      "## Related Issues",
      "```",
      "## Related Issues",
      "- similar: #7 — example inside a fence",
      "```",
      "- similar: #8 — real",
      "~~~md",
      "- depends-on: #9",
      "~~~",
    ].join("\n");
    expect(parseRelatedIssues(REPO, 100, body).map((r) => r.number)).toEqual([8]);
  });

  it("drops unknown labels, non-list lines, and a target that is not first after the colon", () => {
    const body = [
      "## Related Issues",
      "- related: #1 — not one of the five labels",
      "similar: #2 — not a list item",
      "- similar: see #3 — target not first after the colon",
      "- similar: #4a — not a number boundary",
      "- Similar: #5 — label case is folded",
    ].join("\n");
    expect(parseRelatedIssues(REPO, 100, body)).toEqual([
      { relation: "similar", repo: REPO, number: 5 },
    ]);
  });

  it("drops a self-reference, also written with the full repository", () => {
    const body = ["## Related Issues", "- similar: #100", `- similar: ${REPO}#100`, "- similar: #101"].join("\n");
    expect(parseRelatedIssues(REPO, 100, body).map((r) => r.number)).toEqual([101]);
  });

  it("folds a repository written in another letter case onto the source spelling", () => {
    const body = ["## Related Issues", "- similar: ACME/Widgets#7"].join("\n");
    expect(parseRelatedIssues(REPO, 100, body)).toEqual([
      { relation: "similar", repo: REPO, number: 7 },
    ]);
  });

  it("returns nothing for an empty body, a null body, or a body without the section", () => {
    expect(parseRelatedIssues(REPO, 1, null)).toEqual([]);
    expect(parseRelatedIssues(REPO, 1, "")).toEqual([]);
    expect(parseRelatedIssues(REPO, 1, "- similar: #2")).toEqual([]);
  });
});

describe("extractRelatedIssueEdges: typed edges to issue vector IDs (#305)", () => {
  it("computes issue vector IDs, keeps the relation as edge kind, and the first line per target", async () => {
    const body = [
      "## Related Issues",
      "- similar: #203",
      "- depends-on: other/repo#5",
      "- supersedes: #203 — same target again, dropped",
    ].join("\n");

    expect(await extractRelatedIssueEdges(REPO, 305, body)).toEqual([
      { dstVectorId: await vectorId(REPO, 203), dstSlug: issueSlug(REPO, 203), edgeKind: "similar" },
      { dstVectorId: await vectorId("other/repo", 5), dstSlug: "other/repo#5", edgeKind: "depends-on" },
    ]);
  });
});

describe("parseCitedIssues: references anywhere in a body (#404)", () => {
  const cited = (body: string | null) => parseCitedIssues(REPO, 100, body).map((r) => issueSlug(r.repo, r.number));

  it("reads the three written forms, each target once, in order of appearance", () => {
    expect(
      cited(
        [
          "前回の判断（#12）と、other/repo#5 を見る。#12 は再掲。",
          `- https://github.com/a/b/issues/7#issuecomment-99、https://github.com/a/b/pull/8/files`,
          "Fixes #13.",
        ].join("\r\n"),
      ),
    ).toEqual([`${REPO}#12`, "other/repo#5", "a/b#7", "a/b#8", `${REPO}#13`]);
  });

  it("folds the source repository's letter case and drops self-references in every form", () => {
    expect(
      cited(`#100 ${REPO}#100 https://github.com/${REPO.toUpperCase()}/issues/100 ACME/Widgets#7`),
    ).toEqual([`${REPO}#7`]);
  });

  it("does not read fenced code, also inside a list item or a quote", () => {
    expect(
      cited(
        [
          "```", "#1", "```js", "#2", "```",
          "1. step", "", "    ~~~", "    #3", "    ~~~",
          "> ```", "> #4", "> ```",
          "- ```", "  #5", "  ```",
          "#6",
          "```unclosed", "#7",
        ].join("\n"),
      ),
    ).toEqual([`${REPO}#6`]);
  });

  it("does not read inline code, and an unpaired backtick hides nothing outside its block", () => {
    expect(cited("`#1` ``a ` #2`` ```#3``` #4")).toEqual([`${REPO}#4`]);
    expect(cited("- a ` stray\n- see #5\n- another ` one\n\n` #6\n\n#7 `")).toEqual([
      `${REPO}#5`, `${REPO}#6`, `${REPO}#7`,
    ]);
  });

  it("reads a link's destination and not its text", () => {
    expect(
      cited(
        [
          "[#1](https://github.com/a/b/issues/2) [#3 の判断](docs/x.md) [heading](#4-notes)",
          '<a href="https://github.com/c/d/pull/5">#6</a> <a href="https://redirect.github.com/c/d/issues/7">#7</a>',
        ].join("\n"),
      ),
    ).toEqual(["a/b#2", "c/d#5"]);
  });

  it("does not read other URLs, anchors, colours, entities or numbers that run into a word", () => {
    expect(
      cited(
        "https://example.com/a/b/issues/1 https://example.com/x#2 https://github.com/a/b/commit/3 " +
          "page.md#4 a/b/c#5 &#39; #001122 #12ab #0 ##6 https://github.com/a/b/issues/7x",
      ),
    ).toEqual([]);
  });

  it("returns nothing for an empty or null body", () => {
    expect(cited(null)).toEqual([]);
    expect(cited("")).toEqual([]);
  });

  it("stays fast on a body built to make the patterns backtrack", () => {
    const started = Date.now();
    for (const unit of ["[", "<a ", "`a``b```", "[a](", "a/", "#", "<a href='x'>"]) {
      cited(unit.repeat(Math.ceil(65536 / unit.length)));
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("extractIssueEdges: one edge per target, the typed one first (#404)", () => {
  it("adds cites edges for the targets no Related Issues line types", async () => {
    const body = "See #203 and #7.\n\n## Related Issues\n- similar: #203 — because of other/repo#5";
    expect((await extractIssueEdges(REPO, 305, body)).map((e) => [e.edgeKind, e.dstSlug])).toEqual([
      ["similar", issueSlug(REPO, 203)],
      ["cites", issueSlug(REPO, 7)],
      ["cites", "other/repo#5"],
    ]);
  });
});
