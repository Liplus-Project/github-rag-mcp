# 同一実体の集約

## 目的

同じファイルの文書と diff、同じ issue / PR の本体とコメントが `top_k` の枠を奪い合わないようにし、要求した件数だけ独立した対象が返るようにする。畳んだ行も捨てずに参照として残す。

## 要求

- **R-1 実体の決め方** — 行が指す対象で実体を決める。
  - ファイルの `doc` 行と、そのファイルを変えた各 commit の `diff` 行は、`file:{repo}:{path}` で 1 つにする。
  - issue とその `issue_comment` 行、PR とその `pr_review` / `pr_review_comment` 行は、`thread:{repo}:{番号}` で 1 つにする。
  - 同じ commit が変えた別々のファイル、issue とそれを閉じる PR、別 repository にある同じ path のファイルは、別の実体のままにする。
  - `wiki_doc` と `release` は行ごとに別の実体とする。実体を決める値が欠けている行も、その行だけで 1 つの実体とする。
- **R-2 代表の選び方** — 融合・再順位付け・時刻順の並べ替えの後で、最も上位の行を代表にする。最新の版を代表に固定しない。
- **R-3 件数の数え方** — `top_k` は実体の数で数える。集約は並べ替えの後、件数で切る前に行い、索引には手を加えない。
- **R-4 返す形** — 他の行を吸収した代表には `same_entity: { count, others }` を付ける。`count` は代表を含む行数（2 以上）、`others` は畳んだ行の参照（種類・URL・更新時刻・score・`vector_id`、diff なら commit SHA など。時系列スキャンの行は score と `vector_id` を持たないので、`others` にも付かない）。何も吸収していない結果には付けない。代表の既存のフィールドは変えない。
- **R-5 新旧の印** — 1 つの実体の中で `diff` と `doc` の行に異なる更新時刻が 2 つ以上あるとき、その行（代表と `others` の両方）に `recency` を付ける。最も新しい行が `latest`、それ以外が `superseded`。issue・PR・コメント・review には付けない。時刻を読めない行には付けない。`recency` は順位や score を変えない。

## 適用範囲

- search mode と時系列スキャンの結果（[検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-5、[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)）。関係グラフの軸（`graph_results`）は別の配列で、ここでは集約しない。
- 他 repository への同じファイルの複製は同じ実体とみなさない（内容の同一性を索引が持たないため）。

## 合格条件

- **R-1** — 文書行と同じファイルの diff 行が 1 つの実体になり、1 つの commit が変えた 2 つのファイルは 2 つの実体のまま。issue とそれを閉じる PR は別の実体。Wiki のページは文書のファイル名前空間に入らない。
- **R-2** — 古い diff が最上位のとき、それが代表として残る。
- **R-3** — 代表どうしの順位は並べ替えの順を保つ。行が空なら空の配列。
- **R-4** — 吸収した代表にだけ `same_entity` があり、`count` が畳んだ行数 + 1。
- **R-5** — issue とそのコメントには何も付かない。種類が混ざった集まりでは diff・doc の行だけが比べられる。時刻が 1 つしかないとき、時刻が同じとき、時刻を読めないときは付かない。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/aggregate.test.ts` の entityKey 群（「gives a doc row and every diff row of that file one key」、「keeps two files touched by ONE commit as two entities (referent, not event)」、「keeps the same path in two different repos apart (cross-repo copies are out of scope)」、「gives an issue and its top-level comments one key」、「gives a PR, its reviews and its inline review comments one key」、「keeps an issue and the PR that closes it as two entities」、「keeps wiki pages out of the file namespace」、「falls back to the row identity when the keying field is missing」）。
- **R-2** — `src/aggregate.test.ts` 「keeps the highest-ranked row as representative and the rest as others」、「does not pin the newest version — an older diff ranked top stays the answer」。
- **R-3** — `src/aggregate.test.ts` 「preserves rank order of the representatives」、「returns an empty array for an empty pool」、「`subagent への委譲はいつ必須になるのか`: doc + diff of one file collapse」、「`wiki sync sidebar integrity check`: one file across two commits collapses」。
- **R-4** — `src/hybrid-search.workers.test.ts` 「lists an issue's comments under same_entity and leaves the other fields as they were」、「gives each folded diff its commit SHA」（search mode の応答）、「returns folded rows and next_cursor in the response, and records the folded rows as sources (#374)」（スキャンの応答）。`src/scan.workers.test.ts` 「folds an issue and its comments, keeping the newest row's own fields」。
- **R-5** — `src/aggregate.test.ts` の markRecency 群（「marks nothing for an issue and its comments (issue #269)」、「compares only diff/doc rows in a mixed group (issue #269)」、「marks older rows superseded and newest latest」、「marks nothing for a single row or equal timestamps」、「leaves unparsable timestamps unmarked」）。`src/scan.workers.test.ts` 「marks recency across a file's doc row and its diffs」。

## 実現

- [src/aggregate.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/aggregate.ts) — 実体の key、集約、新旧の印
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — 結果への `same_entity` と `recency` の付与
