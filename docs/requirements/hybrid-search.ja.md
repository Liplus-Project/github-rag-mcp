# 検索（`search` の search mode）

## 目的

エージェントが自然文・識別子・番号のどれで問うても、意味の近さと語の一致の両方から、いま必要な GitHub の状態（issue・PR・release・文書・Wiki・diff・コメント・review）を少ない呼び出しで引き出せるようにする。

## 要求

- **R-1 モードの選び方** — `search` は 1 つのツールで 3 つのモードを持つ。`vector_ids` があれば本文の取得（[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)）、`query` が空か省略なら時系列スキャン（[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)）、それ以外が search mode。
- **R-2 候補の取得** — クエリを埋め込み、Vectorize（dense）と D1 FTS5（sparse、[全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)）を並列に引く。repo・state・種類・milestone・文書の `path_prefix` は両側で検索前に絞る。内部の取得件数は `top_k × 5`（最大 50）。`top_k` は既定 10、最大 50。
- **R-3 融合** — 両方の順位を Reciprocal Rank Fusion で合成する。`score = Σ 1 / (60 + rank)`（rank は 1 始まり、片方にしか無い候補はその片方だけの寄与）で、score の降順に並べる。
- **R-4 後からの絞り込み** — `labels`（すべて含む）と `assignee` と、更新時刻の窓 `[since, until)` は、融合後の候補に適用する。`doc_context: "matched"` では、全文索引の候補を取るときにも同じ条件で絞る。日時として読める `since` と `until` は、[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)の R-2 と同じ UTC の形に直してから比べ、応答の `since` と `until` にもその値を載せる。日時として読めない値と、直すと年が 4 桁に収まらない値は、そのまま使う。
- **R-5 再順位付けと集約** — 既定では絞り込み後の候補を cross-encoder で並べ直し（[再順位付け](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.ja.md)）、同じ実体の行を 1 件にまとめ（[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)）、実体の数で `top_k` 件に切って返す。
- **R-6 融合の切り替え** — `fusion` は `rrf`（省略時）、`dense_only`、`sparse_only`。入力 schema は既定値を宣言せず、省略と明示の `rrf` を区別できるようにする。
- **R-7 literal クエリの案内** — `fusion` を省略し、前後の空白を除いたクエリが literal トークン 1 つ（`#` と ASCII 数字、ASCII 数字だけ、数字を 1 文字以上含む 7〜40 文字の 16 進）のとき、応答に `hint: { reason: "literal_query", suggest: { fusion: "sparse_only" }, message }` を付ける。`hint` 以外の応答は `fusion: "rrf"` を明示した呼び出しと同じにする。`fusion` を明示した呼び出し、自然文、スキャン、本文の取得には付けない。
- **R-8 返す値** — 各結果は repository・種類・state・label・milestone・assignee・URL・融合 score・`vector_id` と、`dense_score`・`sparse_score`・`dense_rank`・`sparse_rank`・`rerank_score` を持つ。応答の上位には `fusion`、`dense_candidates`、`sparse_candidates`、`rerank_requested`、`rerank_applied`、`filters_unmatched` を持つ。文書の URL はパスの各部分を符号化し、`#`・`?`・`%`・空白を含むパスでもその文書を指す。`blob/HEAD` の形にし、既定のブランチの名前によらず開ける。`doc_path` は元のパスのまま返す。release の URL も tag を同じように符号化し、tag の `/` は区切りのまま残す。
- **R-9 絞り込みの不成立** — `repo` はフルスラッグ（`owner/repo`）の完全一致。候補が 0 件のときだけ存在確認を行い、指定した repository に索引済みの行が 1 件も無ければ `filters_unmatched` に `repo` を、repository はあるがその中に `path_prefix` に当たる文書が無ければ `path_prefix` を載せる。`filters_unmatched` は常に存在し、`[]` は不一致が確認されなかったことを表す。確認自体が失敗したときは何も載せない。
- **R-10 文書の path prefix** — `path_prefix` は `type: "doc"` のときだけ使える。repository からの相対 directory で、末尾が `/`、先頭 `/`・バックスラッシュ・NUL・空の segment・`.` / `..` を含まず、UTF-8 で 64 バイト以内。満たさない値は拒否する。前方一致は、その prefix で始まる path だけを含み、隣の directory を含まない。
- **R-11 時刻順** — `sort` が `updated_desc` か `created_desc` のときは、score ではなく更新時刻の新しい順に並べる。索引は作成時刻を持たないので、`created_desc` も更新時刻で並び、`sort` の説明にそう書く。作成時刻で並ぶのは[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)だけである。

## 適用範囲

- サインイン済みの利用者が、ブリッジ経由で呼ぶ `search`（[MCP 提供面](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.ja.md)）。
- 返るのは索引済みの状態で、GitHub の最新状態ではない。linked PR・branch・CI・sub-issue などの最新の集約が必要なときは、`gh` や webhook 側で補う。

## 合格条件

- **R-1** — `vector_ids` を渡すと `query` があっても本文の取得になり、`query` を空にすると dense・sparse・再順位付けを通らない。
- **R-2** — repo・種類・path prefix の指定で、dense・sparse のどちらの候補もその範囲に限られる。`top_k` が 3 なら両側から 15 件ずつ、省略時と 50 なら 50 件ずつ取り、省略時の結果は 10 件。51 は拒否する。
- **R-3** — 両方に出た候補は寄与の合計、片方だけの候補は片方の寄与（もう片方は null）を持ち、score の降順で返る。`k` は 60。
- **R-4** — 指定した label をすべて持つ候補だけが残る。整数秒の `since` は、同じ秒の行を小数の有無によらず含み、整数秒の `until` は含まない。同じ時刻を時差付きで渡しても同じ結果になる。`doc_context: "matched"` では、全文索引の候補の件数もその窓に限られる。応答の `since` と `until` は、ミリ秒まである UTC の形になる。日時として読めない値は変えずに比べ、応答にもそのまま載せる。
- **R-5** — `top_k: 10` に対して、まとめた後の実体が最大 10 件返る。
- **R-6** — `sparse_only` で dense が引かれず、`dense_only` で sparse が引かれない。
- **R-7** — `#251`、`2bf5ed5` のようなクエリに省略時だけ `hint` が付き、件数・順位・score は明示 `rrf` と同じ。`defaced` のような 16 進の英字だけの語、複数トークン、前後に語が付いたトークンには付かない。
- **R-8** — 結果ごとに `vector_id` と debug 用の score・順位があり、rerank を使わないときは `rerank_score` が null。文書の URL は `blob/HEAD` を使う。`#`・`?`・`%`・空白を含むパスの文書の URL は符号化され、`doc_path` は元のまま。ふつうの英数字のパスの URL は変わらない。`#`・`%`・`/` を含む tag の release の URL は、`/` を残して符号化される。
- **R-9** — 存在しない repository、短い repository 名には `filters_unmatched: ["repo"]` が付く。存在する repository での本当の 0 件では `[]`。候補があるときは確認の読み取りが起きない。repository が不一致のときは `path_prefix` を責めない。
  - 失敗時: 確認の読み取りが失敗したときは `[]` で、不一致を主張しない。
- **R-10** — `docs/` は通り、`docs`・`/docs/`・`docs/../x/` は拒否され、`type` が `doc` 以外では使えない。64 バイトの判定は JavaScript の文字数ではなく UTF-8 バイト数。`docs/` の範囲に `docs-old/` が入らない。
- **R-11** — `query` があるとき、`updated_desc` でも `created_desc` でも、score の順ではなく更新の新しい順に返る。`sort` の説明に、`query` があるときの `created_desc` が更新時刻で並ぶことが書かれている。

## 確認方法

CI テストはルートの `npm test` と `mcp-server/` の `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/literal-query.workers.test.ts` 「gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode」（モードの分岐を通る）。`src/hybrid-search.workers.test.ts` の mode selection 群（「fetches the named rows when vector_ids is given with a query」、「scans by time without dense, sparse or rerank when the query is empty」ほか 3 件）。
- **R-2** — `src/fts.workers.test.ts` 「filters by repo」、「filters by type within a repo」、「pre-filters doc candidates by repository-relative path prefix」（sparse 側）。`src/hybrid-search.workers.test.ts` 「restricts the dense and the sparse candidates by …」の 8 件（repo・state・種類・milestone・`path_prefix` を両側で。dense 側は、渡された絞り込みを適用する Vectorize の代役で確かめる）、「fetches top_k x 5 candidates up to 50 from each side when top_k is …」の 3 件（3・省略・50）、「rejects a top_k above 50」。
- **R-3** — `src/fts.test.ts` の reciprocalRankFusion 群（「pins the RRF formula score = sum 1/(k+rank), default k=60」ほか）。
- **R-4** — `src/hybrid-search.workers.test.ts` 「keeps only the fused candidates that carry …」の 4 件（label 1 つ、複数の label すべて、`assignee`、両方の併用。融合後の適用は、候補の件数と残った候補の順位・score が絞り込み無しの呼び出しと同じことで確かめる）。時刻の窓は同じファイルの time window 群（「keeps the dense and the sparse rows inside bounds given as …」と「restricts the doc_context=matched candidates in SQL to bounds given as …」の各 2 件（整数秒・時差付き）、「compares a value that is no date as it is」）。
- **R-5** — [再順位付け](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.ja.md)、[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md) のテスト。
- **R-6** — `mcp-server/test/search-tool-schema.test.js` 「fusion guidance names sparse_only for exact strings and the literal-query hint」（説明文）。`src/hybrid-search.workers.test.ts` の fusion switch 群（「queries both sides and joins them when fusion is omitted」、同じく「… is rrf」、「does not query the sparse side under dense_only」、「does not embed the query or query the dense side under sparse_only」）。
- **R-7** — `src/literal-query.test.ts` の isLiteralQuery 群と literalQueryHint 群。`src/literal-query.workers.test.ts` 「adds the hint to a default call and leaves the response otherwise equal to explicit rrf」、「gives no hint to an explicit fusion, a natural-language query, scan mode or fetch mode」。
- **R-8** — `src/mcp-stateless-contract.test.ts` 「publishes the full search schema over the modern wire」。URL の符号化は `src/hybrid-search.workers.test.ts` 「encodes #, ?, % and a space in a doc's link and leaves doc_path as stored」。release の URL は同じファイルの 「encodes # and % in a release's link, keeping the tag's /」。
- **R-9** — `src/fts.test.ts` の detectUnmatchedFilters 群（「flags repo when the filter value selects no indexed row」ほか 6 件）。`src/fts.workers.test.ts` 「separates an unmatched repo filter from a genuine zero-hit search」、「matches the full slug exactly (no prefix or suffix match)」、「checks the prefix inside the selected repository」。`mcp-server/test/search-tool-schema.test.js` 「repo description states the full-slug exact match and the unmatched-filter signal」。
- **R-10** — `src/path-prefix.test.ts` 全件。`mcp-server/test/search-tool-schema.test.js` 「path_prefix is exposed as a doc-only directory filter」。
- **R-11** — `src/hybrid-search.workers.test.ts` 「orders by update time, not score, when sort is …」の 2 件。`mcp-server/test/search-tool-schema.test.js` 「descriptions state where vector_id is absent and what created_desc orders by」（説明文）。

## 実現

- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — `search` の処理の流れ
- [src/search-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/search-contract.ts) — 入出力の契約
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — sparse の検索、RRF、絞り込みの不成立の判定
- [src/literal-query.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/literal-query.ts) — literal クエリの判定
- [src/window-bound.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/window-bound.ts) — 時刻の窓の端の書き直し
- [src/path-prefix.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/path-prefix.ts) — 文書の path prefix
