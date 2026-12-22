# 時系列スキャン（`search` の scan mode）

## 目的

「この期間に何が変わったか」を、検索語なしで時刻順に読めるようにする。古い期間にも届き、「該当なし」と「読み切れていない」を呼び出し側が区別できるようにする。

## 要求

- **R-1 スキャンへの切り替え** — `vector_ids` が無く `query` が空か省略のとき、Vectorize・FTS5・再順位付けを通らず、構造化ストアから各面（issue / PR・release・文書・Wiki・diff・コメント・review）の行を集める。並びは `sort` の `updated_desc`（省略時）か `created_desc`。文書の URL はパスの各部分を符号化し、`#`・`?`・`%`・空白を含むパスでもその文書を指す。`doc_path` は元のパスのまま返す。release の URL も tag を同じように符号化し、tag の `/` は区切りのまま残す。
- **R-2 時間の窓** — 窓は半開区間 `[since, until)` で、各面がそれぞれの時刻の列（更新時刻・公開時刻・commit 日時）に対して、ストア側の条件として適用する。窓の中は新しい順に面ごとの上限まで読む。窓に行があれば、窓がどれほど古くても返る。
- **R-3 既定の窓** — `since` を省くと `until` の 7 日前、`until` も省くと現在の 7 日前を使う。
- **R-4 文書の path prefix** — `type: "doc"` の `path_prefix` はストア側の問い合わせに渡し、返った行も前方一致で確かめる。prefix 外の新しい文書がどれほど多くても、prefix 内の行が返る。
- **R-5 打ち切りの報告と遡り** — 応答の上位に `truncated` と `next_until` を持つ。
  - `truncated` は、面の上限まで読んだとき、集めた行が 1 ページで扱う行数（R-7）で切れたとき、または集めた実体が `top_k` を超えたときに `true` にする。
  - `next_until` は、続きがあるときに次の `until` に渡す値で、無ければ `null`。同じ `since` で `null` になるまで繰り返すと、窓の行に取りこぼしなく届く。同じ実体が後のページにもう一度出ることはある。
  - `updated_desc` では、上限まで読んだ各面で読めた最も古い時刻と、1 ページで扱う行数で切れた所の時刻のうち、最も新しいものを下限とし、下限より古い行はそのページに載せず、後のページに回す。
  - `next_until` の値は、`top_k` で切ったときは返った最後の代表の時刻、`top_k` では切らず面の上限か行数で切れたときは下限とする。絞り込みで 0 件になったページにも入る。畳んだ行の時刻は使わない。
  - `created_desc` は窓（更新時刻）と並び（作成時刻）が違い、遡れる値が無いため、常に `null` とし、下限も使わない。
  - ページの境目と同じ時刻で載らなかった行には届かない（https://github.com/Liplus-Project/github-rag-mcp/issues/380 ）。
- **R-6 repository の不一致** — 候補が 0 件で、すべての取得元が完了したときだけ、時間・種類・path の条件を外して、構造化ストアの全面で `repo` の行があるかを確かめる。どこにも無ければ `filters_unmatched` に `repo` を載せる。窓の外や別の種類にだけある repository は `[]`。確認の失敗や不正な応答では載せない。スキャンでは `path_prefix` の不一致を判定しない。
- **R-7 同一実体の集約** — 時刻順に並べた後、件数で切る前に同じ実体の行をまとめる（[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)）。
  - まとめる対象は、絞り込んで並べた行の先頭から `min(top_k * 5, 100)` 行まで。応答の大きさと、検索履歴に残す資料の数を抑えるため。まとめた結果、実体が `top_k` より少ないページもある。
  - `updated_desc` では、切れた所と同じ時刻の行は残すので、その分だけこの行数を超えることがある。`created_desc` ではちょうどこの行数で切る。

## 適用範囲

- `search` を `query` なしで呼んだとき。`vector_ids` があれば本文の取得が優先する（[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)）。
- 行は構造化ストアから読むため、`vector_id` を持たない。

## 合格条件

- **R-1** — スキャンで dense・sparse・再順位付けが呼ばれない。各面に 1 行ずつあるとき全面の行が返り、省略時と `updated_desc` では更新の新しい順、`created_desc` では作成の新しい順に並ぶ。`#`・`?`・`%`・空白を含むパスの文書の URL は符号化され、`doc_path` は元のまま。ふつうの英数字のパスの URL は変わらない。`#`・`%`・`/` を含む tag の release の URL は、`/` を残して符号化される。
- **R-2** — 1,200 行を超える索引の古い広い窓・古い狭い窓に、その窓の行がちょうど返る。新しい側の窓も従来どおり返る。`since` の時刻の行は含まれ、`until` の時刻の行は含まれない。上限を超える窓では新しい側から上限件が返る。各面は自分の時刻の列で窓を切る。
- **R-3** — `until` だけを渡すと、`until` の 7 日前から `until` までが窓になる。
- **R-4** — prefix 外の新しい文書が上限を埋める状況でも、prefix 内の文書が返る。
- **R-5** — ストアの上限で読み切ったとき、集めた行が 1 ページで扱う行数で切れたとき、または集めた実体が 1 ページより多いときに `truncated: true`。空の窓では `false` と `next_until: null`。1 つの面が上限まで読まれて数件の実体に畳まれ、別の面にもっと古い行がある窓でも、どの面も上限に達さず行数だけで各ページが切れる窓でも、`next_until` で遡ると全行に代表か `same_entity.others` として届く。絞り込みで 0 件になったページからも遡れる。`created_desc` では `next_until` が `null`。
- **R-6** — 存在しないフルスラッグと短い repository 名で `["repo"]`、存在する repository の空の窓で `[]`。どの面にだけある repository でも `[]`。取得元の 1 つが使えないときは不一致を主張しない。候補があるとき、`repo` が無いとき、取得が完了していないときは確認しない。
- **R-7** — [同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md) の合格条件に従う。同時刻の行が無ければ、1 ページの代表と `others` の合計は `min(top_k * 5, 100)` 行を超えない。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/literal-query.workers.test.ts` 「gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode」（スキャンの経路を通る）。`src/hybrid-search.workers.test.ts` 「scans by time without dense, sparse or rerank when the query is omitted」、同じく「… is empty」、「collects every surface in time order, without vector_id, when sort is …」の 3 件（省略・`updated_desc`・`created_desc`）。URL の符号化は `src/scan.workers.test.ts` 「encodes #, ?, % and a space in a doc's link and leaves doc_path as stored」。release の URL は同じファイルの 「encodes # and % in a release's link, keeping the tag's /」。
- **R-2** — `src/scan.workers.test.ts` 「reaches a wide old window (was: 0 results, index held 1,200+ rows)」、「reaches a narrow old window and returns exactly its rows」、「keeps the newest-side window working (the case that never broke)」。`src/store.workers.test.ts` の recency window 群（「reaches a window older than the newest `limit` rows」、「treats the window as half-open: since inclusive, until exclusive」、「caps inside the window, newest first, when the window overflows」、「keeps the repo filter and the window independent」、「passes `until` through the /recent-diffs endpoint」、「omitting `until` still means up to now」、「windows the other surfaces on their own timestamp column」）。
- **R-3** — `src/scan.workers.test.ts` 「anchors the default `since` to `until` when only `until` is given」。
- **R-4** — `src/scan.workers.test.ts` 「pushes the prefix below the recency cap instead of starving matching docs」。
- **R-5** — `src/scan.workers.test.ts` 「flags truncated when the store cap ends the read」、「flags truncated when the merged set is longer than the page」、「reports an empty window as not truncated」、「walks backwards page by page using next_until」、「counts top_k in entities and pages from the last representative, not a folded row」、「holds the page above the newest point where a surface stopped at its cap」、「gives next_until for a page that filters emptied」、「folds under created_desc without a floor or next_until」、「reaches every row of the window by following next_until (top_k %i)」、「keeps the rows that share the time the pool stops at」、「stops the page at the newer of the pool's end and a surface's floor」、「cuts the pool by creation time under created_desc」、「reaches every row when the pool, not a surface, ends each page (top_k %i)」。`src/hybrid-search.workers.test.ts` 「returns folded rows and next_until in the response, and records the folded rows as sources (#374)」。
- **R-6** — `src/scan.workers.test.ts` 「distinguishes a missing full slug and a short repo name from an empty window」、「includes repo present only in %s」、「does not turn an unavailable structured source into absence」。`src/scan.test.ts` 「skips probe without repo and when candidates exist」、「does not probe incomplete candidate reads」、「reports only an explicit successful absence result」。`src/mcp-stateless-contract.test.ts` 「serializes scan filters_unmatched on zero-result responses」。
- **R-7** — [同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md) のテスト（集約の処理）。`src/scan.workers.test.ts` 「folds an issue and its comments, keeping the newest row's own fields」、「marks recency across a file's doc row and its diffs」、「does not fold releases or wiki pages」、「folds at most min(top_k * 5, 100) rows a page, even if that leaves fewer entities than top_k」、「cuts the pool by creation time under created_desc」、「counts top_k in entities and pages from the last representative, not a folded row」。`src/hybrid-search.workers.test.ts` 「returns folded rows and next_until in the response, and records the folded rows as sources (#374)」。

## 実現

- [src/scan.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/scan.ts) — スキャンの集約、既定の窓、repository の確認
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — 各面の時間の窓
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — モードの切り替えと応答
