# 時系列スキャン（`search` の scan mode）

## 目的

「この期間に何が変わったか」を、検索語なしで時刻順に読めるようにする。古い期間にも届き、「該当なし」と「読み切れていない」を呼び出し側が区別できるようにする。

## 要求

- **R-1 スキャンへの切り替え** — `vector_ids` が無く `query` が空か省略のとき、Vectorize・FTS5・再順位付けを通らず、構造化ストアから各面（issue / PR・release・文書・Wiki・diff・コメント・review）の行を集める。並びは `sort` の `updated_desc`（省略時）か `created_desc`。文書の URL はパスの各部分を符号化し、`#`・`?`・`%`・空白を含むパスでもその文書を指す。`blob/HEAD` の形にし、既定のブランチの名前によらず開ける。`doc_path` は元のパスのまま返す。release の URL も tag を同じように符号化し、tag の `/` は区切りのまま残す。
- **R-2 時間の窓** — 窓は半開区間 `[since, until)` で、各面がそれぞれの時刻の列（更新時刻・公開時刻・commit 日時）に対して、ストア側の条件として適用する。日時として読める `since` と `until` は、ミリ秒まである UTC の形に直してから比べ、応答の `since` と `until` にもその値を載せる。時差付きの指定も、小数の付いた行の時刻も正しく比べられる。日時として読めない値と、直すと年が 4 桁に収まらない値は、そのまま渡す。窓の中は新しい順に面ごとの上限まで読む。窓に行があれば、窓がどれほど古くても返る。
- **R-3 既定の窓** — `since` を省くと `until` の 7 日前、`until` も省くと現在の 7 日前を使う。
- **R-4 文書の path prefix** — `type: "doc"` の `path_prefix` はストア側の問い合わせに渡し、返った行も前方一致で確かめる。prefix 外の新しい文書がどれほど多くても、prefix 内の行が返る。
- **R-5 打ち切りの報告と遡り** — 応答の上位に `truncated` と `next_cursor` を持つ。
  - `truncated` は、面の上限まで読んだとき、集めた行が 1 ページで扱う行数（R-7）で切れたとき、または集めた実体が `top_k` を超えたときに `true` にする。
  - `next_cursor` は、続きがあるときに次の `cursor` に渡す値で、無ければ `null`。中身は呼び出し側が読むものではない。同じ条件に `cursor` を足して `null` になるまで繰り返すと、同じ時刻の行がどれほど多くても、窓の行に取りこぼしなく届く。同じ実体が後のページにもう一度出ることはある。
  - `updated_desc` では、窓の全行の並びを 1 通りに決める。時刻の新しい順、同じ時刻なら面の決まった順、同じ面なら行の主キーの昇順とし、文字列はバイト順、番号は数として比べる。`next_cursor` はこの並びの中の位置を指し、次のページはその位置より後ろの行だけを読む。
  - 上限まで読んだ各面で最後に読めた行の位置と、1 ページで扱う行数で切れた位置のうち、並びで最も前のものを下限とし、下限より後ろの行はそのページに載せず、後のページに回す。
  - `next_cursor` の位置は、`top_k` で切ったときは返った最後の代表、`top_k` では切らず面の上限か行数で切れたときは下限とする。絞り込みで 0 件になったページにも入る。畳んだ行の位置は使わない。
  - `since` を省いた遡りでは、最初のページの `since` を `cursor` が運び、2 ページ目以降の窓が動かない。`since` を渡したときは、渡した値を使う。
  - 面の取得に失敗したページは、`incomplete: true` を載せ、`next_cursor` を `null` にする。呼び出し側は同じ呼び出しをやり直す。
  - `created_desc` は窓（更新時刻）と並び（作成時刻）が違い、遡れる位置が無いため、`next_cursor` は常に `null` とし、下限も使わない。
  - `cursor` が読めないとき、または空でない `query`・`vector_ids`・`created_desc` と一緒に渡されたときは、入力の誤りとして返す。
  - 遡りの途中で行が書かれることは妨げない。取りこぼしが無いのは、最初のページから最後のページまで変わらずに窓の中にある行である。途中で更新された行は新しい時刻へ移るので、まだ読んでいなければその遡りには出ない。途中で足された行は、位置より後ろに入れば出て、前に入れば出ない。どちらも、最初から読み直せば届く。
- **R-6 repository の不一致** — 候補が 0 件で、すべての取得元が完了したときだけ、時間・種類・path の条件を外して、構造化ストアの全面で `repo` の行があるかを確かめる。どこにも無ければ `filters_unmatched` に `repo` を載せる。窓の外や別の種類にだけある repository は `[]`。確認の失敗や不正な応答では載せない。スキャンでは `path_prefix` の不一致を判定しない。
- **R-7 同一実体の集約** — 時刻順に並べた後、件数で切る前に同じ実体の行をまとめる（[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)）。
  - まとめる対象は、絞り込んで並べた行の先頭から `min(top_k * 5, 100)` 行まで。応答の大きさと、検索履歴に残す資料の数を抑えるため。まとめた結果、実体が `top_k` より少ないページもある。

## 適用範囲

- `search` を `query` なしで呼んだとき。`vector_ids` があれば本文の取得が優先する（[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)）。
- 行は構造化ストアから読むため、`vector_id` を持たない。
- 小数の付いた `since` / `until` を指定したとき、同じ秒の中の並びは文字列の順なので、小数の無い行と前後することがある。

## 合格条件

- **R-1** — スキャンで dense・sparse・再順位付けが呼ばれない。各面に 1 行ずつあるとき全面の行が返り、省略時と `updated_desc` では更新の新しい順、`created_desc` では作成の新しい順に並ぶ。文書の URL は `blob/HEAD` を使う。`#`・`?`・`%`・空白を含むパスの文書の URL は符号化され、`doc_path` は元のまま。ふつうの英数字のパスの URL は変わらない。`#`・`%`・`/` を含む tag の release の URL は、`/` を残して符号化される。
- **R-2** — 1,200 行を超える索引の古い広い窓・古い狭い窓に、その窓の行がちょうど返る。新しい側の窓も従来どおり返る。`since` の時刻の行は含まれ、`until` の時刻の行は含まれない。上限を超える窓では新しい側から上限件が返る。各面は自分の時刻の列で窓を切る。整数秒の `until` は、同じ秒の行を小数の有無によらず含まず、整数秒の `since` は含む。同じ時刻を時差付きで渡しても同じ結果になる。日時として読めない値は変えずにストアへ渡る。
- **R-3** — `until` だけを渡すと、`until` の 7 日前から `until` までが窓になる。
- **R-4** — prefix 外の新しい文書が上限を埋める状況でも、prefix 内の文書が返る。
- **R-5** — ストアの上限で読み切ったとき、集めた行が 1 ページで扱う行数で切れたとき、または集めた実体が 1 ページより多いときに `truncated: true`。空の窓では `false` と `next_cursor: null`。1 つの面が上限まで読まれて数件の実体に畳まれ、別の面にもっと古い行がある窓でも、どの面も上限に達さず行数だけで各ページが切れる窓でも、複数の面にわたって 1 ページの行数より多い行が同じ時刻を持ち、番号が数と文字列で違う順に並ぶ窓でも、`next_cursor` で遡ると全行に代表か `same_entity.others` として届き、どのページも `top_k` 実体を超えない。絞り込みで 0 件になったページからも遡れる。`created_desc` では `next_cursor` が `null`。面の取得に失敗したページは `incomplete: true` と `next_cursor: null` になり、同じ呼び出しをやり直して遡ると、その面の行にも届く。`since` を省いた遡りで、時間がたっても各ページの `since` は同じ。空・途中で切れた値・時刻・形の合わない値の `cursor` と、`query`・`vector_ids`・`created_desc` と一緒の `cursor` は、エラーになる。
- **R-6** — 存在しないフルスラッグと短い repository 名で `["repo"]`、存在する repository の空の窓で `[]`。どの面にだけある repository でも `[]`。取得元の 1 つが使えないときは不一致を主張しない。候補があるとき、`repo` が無いとき、取得が完了していないときは確認しない。
- **R-7** — [同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md) の合格条件に従う。1 ページの代表と `others` の合計は `min(top_k * 5, 100)` 行を超えない。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/literal-query.workers.test.ts` 「gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode」（スキャンの経路を通る）。`src/hybrid-search.workers.test.ts` 「scans by time without dense, sparse or rerank when the query is omitted」、同じく「… is empty」、「collects every surface in time order, without vector_id, when sort is …」の 3 件（省略・`updated_desc`・`created_desc`）。URL の符号化は `src/scan.workers.test.ts` 「encodes #, ?, % and a space in a doc's link and leaves doc_path as stored」。release の URL は同じファイルの 「encodes # and % in a release's link, keeping the tag's /」。
- **R-2** — `src/scan.workers.test.ts` 「reaches a wide old window (was: 0 results, index held 1,200+ rows)」、「reaches a narrow old window and returns exactly its rows」、「keeps the newest-side window working (the case that never broke)」。`src/store.workers.test.ts` の recency window 群（「reaches a window older than the newest `limit` rows」、「treats the window as half-open: since inclusive, until exclusive」、「caps inside the window, newest first, when the window overflows」、「keeps the repo filter and the window independent」、「passes `until` through the /recent-diffs endpoint」、「omitting `until` still means up to now」、「windows the other surfaces on their own timestamp column」）。窓の端は `src/scan.workers.test.ts` 「splits rows at a bound given in %s」、`src/scan.test.ts` 「passes a bound on as it is when it is no date or leaves four-digit years」。
- **R-3** — `src/scan.workers.test.ts` 「anchors the default `since` to `until` when only `until` is given」。
- **R-4** — `src/scan.workers.test.ts` 「pushes the prefix below the recency cap instead of starving matching docs」。
- **R-5** — `src/scan.workers.test.ts` 「flags truncated when the store cap ends the read」、「flags truncated when the merged set is longer than the page」、「reports an empty window as not truncated」、「walks backwards page by page using next_cursor」、「counts top_k in entities and pages from the last representative, not a folded row」、「holds the page above the newest point where a surface stopped at its cap」、「gives next_cursor for a page that filters emptied」、「folds under created_desc without a floor or next_cursor」、「reaches every row of the window by following next_cursor (top_k %i)」、「cuts the pool between rows that share a time and goes on with the rest of them」、「stops the page at the newer of the pool's end and a surface's floor」、「cuts the pool by creation time under created_desc」、「reaches every row when the pool, not a surface, ends each page (top_k %i)」、「reaches every row when more rows than a page share one time on several surfaces (top_k %i, #380)」、「orders keys of one time as the store does: numbers as numbers, text by its bytes (#380)」、「gives no cursor for a page a surface failed on, and reaches its rows when the call is repeated (#380)」。`src/scan.test.ts` 「keeps the first page's default since on later pages」、「reads a well-formed cursor」、「does not read %s」。`src/memory-e2e.workers.test.ts` 「one failed scan surface returns retrieval but never saves a partial success trace」。`src/hybrid-search.workers.test.ts` 「rejects a cursor it cannot read or cannot apply (#380)」。`src/hybrid-search.workers.test.ts` 「returns folded rows and next_cursor in the response, and records the folded rows as sources (#374)」。
- **R-6** — `src/scan.workers.test.ts` 「distinguishes a missing full slug and a short repo name from an empty window」、「includes repo present only in %s」、「does not turn an unavailable structured source into absence」。`src/scan.test.ts` 「skips probe without repo and when candidates exist」、「does not probe incomplete candidate reads」、「reports only an explicit successful absence result」。`src/mcp-stateless-contract.test.ts` 「serializes scan filters_unmatched on zero-result responses」。
- **R-7** — [同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md) のテスト（集約の処理）。`src/scan.workers.test.ts` 「folds an issue and its comments, keeping the newest row's own fields」、「marks recency across a file's doc row and its diffs」、「does not fold releases or wiki pages」、「folds at most min(top_k * 5, 100) rows a page, even if that leaves fewer entities than top_k」、「cuts the pool by creation time under created_desc」、「counts top_k in entities and pages from the last representative, not a folded row」。`src/hybrid-search.workers.test.ts` 「returns folded rows and next_cursor in the response, and records the folded rows as sources (#374)」。

## 実現

- [src/scan.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/scan.ts) — スキャンの集約、並びと `cursor`、既定の窓、repository の確認
- [src/window-bound.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/window-bound.ts) — 時刻の窓の端の書き直し
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — 各面の時間の窓と並び
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — モードの切り替えと応答
