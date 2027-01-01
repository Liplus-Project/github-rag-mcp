# 本文の取得（`vector_ids` と `include_content`）

## 目的

検索であたりを付けた行の本文を、`gh` や grep に持ち替えずに同じツールで読めるようにする。読んだ本文が索引の複製か GitHub の最新かを、応答の形で区別できるようにする。

## 要求

- **R-1 保存済み本文の取得** — `vector_ids` を渡すと、索引がその行について持っている本文を返す。対象は索引済みの全種類（issue・PR・コメント・review・行コメント・release・diff・文書・Wiki）。本文は D1 から読み、GitHub API は呼ばない。
- **R-2 優先と絞り込み** — `vector_ids` があれば `query`・並び順・すべての絞り込みを無視する。1 回に渡せる ID は最大 50。
- **R-3 由来の表示** — 応答は `content_source: "index"` と `content_max_chars`（取り込み上限 8000）を持ち、各行は `content_chars` と `content_truncated` を持つ。`content_truncated` は文字数が上限に達していれば `true` とする。
- **R-4 行の識別** — 各行は渡された `vector_id` と、種類ごとの識別（release の tag、文書の path、Wiki の slug、diff の commit SHA と file path、行コメントの diff 上の位置、コメントの親番号）を持つ。
- **R-5 部分的な成功** — 知らない ID・失効した ID は `not_found` に載せ、残りの行は返す。同じ ID を重ねて渡しても 1 行だけ返し、空の ID は無視する。1 件も解決しなくてもエラーにしない。
- **R-6 `vector_id` の配布** — search mode の結果と、その `same_entity.others` の各要素は `vector_id` を持つ。スキャンの行は持たない。`vector_id` は結果から行に届くための取っ手であり、永続的な識別子ではない。
- **R-7 最新本文の inline** — `include_content: true` のときは、上位の文書の本文を GitHub contents API から、Wiki の本文を `raw.githubusercontent.com/wiki` から読み、結果に inline する。種類ごとに最大 5 件。文書・Wiki 以外の行には影響しない。パスに `#`・`?`・`%`・空白を含む文書も、パスの各部分を符号化した URL で読む。文書は Worker の読み取り用の token で読み（[Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md)）、読むのは索引にある行のリポジトリとパスだけである。本文を読めなかった行には、本文の代わりに `content_error` を付ける。GitHub が断ったときは `{ "reason": "github_status", "status": <GitHub の status> }`、そのほかの失敗は `{ "reason": "fetch_failed" }` とする。token や GitHub の応答の中身は載せず、検索そのものは成功する。

## 適用範囲

- `search` の fetch mode（R-1〜R-5）と search mode（R-6、R-7）。
- 保存済み本文は埋め込みの入力と同じもので、8000 文字で切られている。最新の全文が要るときは `include_content` か GitHub を読む。

## 合格条件

- **R-1** — 9 種類すべての行の本文が 1 回の呼び出しで返る。
- **R-2** — `vector_ids` を渡すと、`query`・並び順・絞り込みが結果を変えない。50 件の ID は受け付け、51 件は拒否する。
- **R-3** — 上限未満の本文は `content_truncated: false`、上限ちょうどの本文は `true`。文字数はバイトではなく文字で数える。本文の列が無い行は空の本文を返す。
- **R-4** — release に tag、文書に path、Wiki に slug、diff に commit の位置、行コメントに diff の位置、コメントに親番号が付く。issue 行には種類固有のフィールドが付かない。
- **R-5** — 知らない ID が `not_found` に入り、他の行は返る。全 ID が未知でも成功する。重複 ID は 1 行、空の ID は `not_found` に入らない。空の ID 一覧では問い合わせを発行しない。
- **R-6** — search mode の各結果と `same_entity.others` の各要素の `vector_id` を渡すと、その行の本文が返る。スキャンの行に `vector_id` は無い。
- **R-7** — 文書と Wiki がそれぞれ 6 件あるとき、上位 5 件ずつにだけ GitHub から読んだ本文が付き、6 件目と issue の行には付かない。`include_content` を省くと GitHub を読まない。`#`・`?`・`%`・空白を含むパスの文書も、その文書の本文が読まれる。文書は利用者の token ではなく Worker の読み取り用の token で読まれる。GitHub が断ったとき、通信に失敗したとき、応答に本文が無いとき、token を取得できないときも検索は成功し、読めなかった行にだけ `content_error` が付き、そこに token も GitHub の応答の中身も現れない。

## 確認方法

CI テストはルートの `npm test` と `mcp-server/` の `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/fetch.workers.test.ts` 「returns content for all nine surfaces in one call」、「returns the non-doc bodies that had no retrieval path before #239」。
- **R-2** — `src/hybrid-search.workers.test.ts` 「returns the named rows in the order given, ignoring …」の 13 件（`query`・`sort`・各絞り込み・`top_k`）、「accepts 50 ids and rejects 51」。
- **R-3** — `src/fetch.test.ts` 「reports the ingest ceiling so the caller can act on it」、「marks a body short of the ceiling as whole」、「marks a body at the ceiling as truncated」、「counts characters, not bytes, so multi-byte bodies are not over-reported」、「returns an empty body rather than throwing when the column is absent」。`src/fetch.workers.test.ts` 「states the source and the ceiling on every response」、「flags a row stored at the ingest ceiling」。
- **R-4** — `src/fetch.test.ts` の per-type identity fields 群。`src/fetch.workers.test.ts` 「carries the per-type identity columns the schema holds」。
- **R-5** — `src/fetch.workers.test.ts` 「returns the live rows and lists the unknown ids」、「reports every id as missing when none resolve, rather than erroring」、「de-duplicates repeated ids instead of returning the row twice」、「drops blank ids rather than reporting them as missing rows」、「returns an empty response for an empty id list without issuing a query」。
- **R-6** — `src/mcp-stateless-contract.test.ts` 「publishes fetch mode as index-derived, truncated, and handle-keyed」、`mcp-server/test/search-tool-schema.test.js` 「vector_ids description states provenance, ceiling, and partial success」、「descriptions state where vector_id is absent and what created_desc orders by」（契約と説明）。`src/hybrid-search.workers.test.ts` 「gives every result and folded row the id that fetch mode takes」、「collects every surface in time order, without vector_id, when sort is …」の 3 件（スキャンの行）。
- **R-7** — `src/hybrid-search.workers.test.ts` 「inlines the live body of the top five docs and the top five wiki pages only」、「reads nothing from GitHub and inlines nothing when it is omitted」（GitHub の応答は代役）。URL の符号化は `src/hybrid-search.workers.test.ts` 「reads a doc whose path has #, ?, % and a space from its encoded URL」。token と失敗は `src/hybrid-search.workers.test.ts` 「reads docs with the Worker's read token and wiki pages with none」、「inlines a scanned doc from its own repository」、「marks each row it could not read and returns the search」、「marks docs, and still reads wiki pages, when no token can be obtained」。サインインから時間がたっても本文が返ることは、本番で確かめる。

## 実現

- [src/fetch.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fetch.ts) — 保存済み本文の取得と行の組み立て
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — fetch mode の切り替えと `include_content`
