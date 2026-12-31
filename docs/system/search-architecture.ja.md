# 検索の構成

`search` の 1 回の呼び出しがどの順に何をするかと、各部品の持ち場をまとめる。何を満たすかは [検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md)、[全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)、[再順位付け](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.ja.md)、[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)、[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md)、[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)、[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)、[文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) が正であり、理由は [検索の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.ja.md) にある。

## モード

| 優先 | 条件 | モード | 読む所 |
|---|---|---|---|
| 1 | `vector_ids` がある | 本文の取得（`src/fetch.ts`） | D1 |
| 2 | `query` が空か省略 | 時系列スキャン（`src/scan.ts`） | `IssueStore` |
| 3 | それ以外 | search mode（`src/mcp.ts`） | Vectorize・D1・Workers AI、結果の仕上げに `IssueStore` |

## search mode の順序

1. 絞り込みの形を確かめ、dense 用の filter と sparse 用の SQL の条件を同じ引数から組む。
2. 内部の取得件数を `min(top_k × 5, 50)` にする。どの経路でも同じにする。最後の集約で行が減るため、再順位付けをしないときも余分に取る。
3. dense（`bge-m3` でクエリを埋め込み、`VECTORIZE.query`）と sparse（D1 の FTS5）を並列に引く。
4. dense と sparse の両方が 0 件のときだけ、絞り込みの不成立を確かめる。先に repository、あればその中の path prefix を見る。
5. RRF（k = 60）で融合する。
6. label・assignee・時刻の窓で絞る。label は個別の欄を見て、無ければ CSV を見る。
7. `rerank` が有効、`sort` が `relevance`、候補が 2 件以上のときに限り、本文の無い候補の本文を D1 から 1 回で補い、再順位付けをする。
8. `sort` が時刻順なら更新時刻で並べ直す。
9. 同じ実体の行を畳み、`top_k` 件に切る。
10. タイトル、`include_content` の本文、`graph_results`、`cited_results` を足す。
11. 資料を識別し、trace を保存する（[検索 feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.ja.md)）。

どの段の付け足し（本文の補完、タイトル、グラフ、引用、trace）が失敗しても、検索そのものは返す。

## 融合

`score(d) = Σ 1 / (60 + rank_r(d))`。`rank_r(d)` は ranker `r` での 1 始まりの順位で、当たらなかった ranker の寄与は 0。dense と sparse の点は尺度が合わないので、点ではなく順位だけを使う。片方だけに当たった行も部分点を得る。

`fusion` を `dense_only` か `sparse_only` にすると、片方の ranker だけを引く。どちらも調査や、意味だけ・文字だけで引きたいときに使う。決まった文字列を探すときは `sparse_only` を使うよう、ツールの説明にも書いてある。

## sparse の問い合わせ

`src/fts.ts` が 1 本の文で 3 つの arm を `UNION ALL` でつなぐ。

| arm | 表 | クエリ | 並び |
|---|---|---|---|
| nat strict | `search_docs_nat_fts_v3` | 分かち書きしたクエリの全トークン | `tier` が先、次に BM25 |
| nat relaxed | 同上 | 分かち書きしたクエリのどれか 1 トークン | 同上（strict の後） |
| code strict | `search_docs_code_fts_v2` | 生のクエリの全トークン | 同上 |

relaxed が見えるのは、strict が件数を埋めきれなかった分だけになる。同じ `vector_id` は良い方を残してから件数で切る。relaxed は全トークンの posting list を辿るので、長いクエリほど読む行が増える。

分かち書きは `src/segment.ts` の `Intl.Segmenter` で、索引する側と検索する側が同じ関数を通る。

## 再順位付けの入力

`@cf/baai/bge-reranker-base` を、埋め込みと同じ `env.AI` の binding で呼ぶ。Worker に tokenizer が無いので、512 token の窓を文字数で見積もり、クエリ 200 文字・組の合計 1700 文字に切る。`rerank: false` は、文字の一致だけで決まる短い識別子のクエリや調査に向き、Workers AI の費用がかからない。

- 本文は、sparse に当たった候補は手元の物を、dense だけの候補は D1 の `search_docs` を 1 回のまとめた問い合わせで読んだ物を使う。候補ごとの問い合わせはしない。
- Workers AI は空の `contexts[].text` を含む呼び出し全体を拒む（エラー 5006）ので、空の候補は先に外す。
- diff は path・commit の見出し・patch の先頭で組み立てる。保存した本文・埋め込み・索引・ID は変えないので、作り直しは要らない。`doc_context: matched` のときは、一致箇所の抜粋をそのまま使う。

## 関係の軸

- `graph_expand: true` のとき、`queryNeighbors` が `WITH RECURSIVE` で 1〜2 段のエッジを向きを問わず辿る。`cites` は辿らない。取得数は `min(top_k × 2, 30)`、`use_memory` のときは 200 件まで取って並べ替えてから同じ数に切る。
- 起点は、返す結果の vector ID と、コメント・review の行が属する issue / PR。
- 2 つの軸の読み方：両方に出た物は、独立した 2 つの経路が一致した最も強い手がかり。keyword の軸だけなら語が一致した物。関係の軸だけなら、語は一致しないが構造の上で隣にある物。
- `cited_results` は別の問い合わせで、切る前の順位から起点を選び、エッジを出る向きに 1 段だけ読む。
- 強められる経路の検証は `src/memory-api.ts` が持つ。強さの key は `[repo, src_slug, dst_slug, edge_kind]` で、2 つの書き手の `edge_kind` は重ならないので衝突しない。

## 時系列スキャン

`IssueStore` の `/recent*` を面ごとに最大 `min(top_k × 5, 100)` 行ずつ読み、1 つの並びにまとめて畳む。並びと `cursor` の決まりは [時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md) にある。

## 本文の 3 つの出どころ

| 欄 | 出どころ | 上限の根拠 |
|---|---|---|
| `vector_ids` の `content` | D1 の `search_docs`。埋め込みの入力そのもの（最大 8000 文字） | 呼び出し側が挙げた ID の数（最大 50） |
| `include_content` の本文 | GitHub の今のファイル。文書は contents API、Wiki は raw | GitHub への request の数（種類ごとに 5 件） |
| `matched_context` | D1 の `doc_sparse_sources` の原文の連続した一部 | 原文の合計 1 MiB、1 件 1400 UTF-16 単位 |

## 一致箇所の抜粋

`doc_context: matched` のときだけ、`src/matched-context.ts` が sparse の問い合わせと抜粋を受け持つ。`graph_results` は変わらない。

### 候補の探し方

1 つの D1 batch で次の arm を引く。

| arm | 表 | 対象の資料 |
|---|---|---|
| 全文 strict / relaxed | `doc_sparse_fts_v1` | 全文が今の先頭と `index_version` に一致する資料 |
| 先頭 strict / relaxed | `search_docs_nat_fts_v3` | それ以外（未準備・範囲外・古い版） |
| code strict | `search_docs_code_fts_v2` | 両方。補助の証拠で、strict と同じ tier に入る |

- どの arm も、件数で切る前に `search_docs` の `repo`・`type`・`state`・`milestone`・`path_prefix`・`labels`・`assignee`・`since`・`until` で絞る。既定の検索では label・assignee・時刻は融合の後に絞る。
- arm ごとに中身の集合が違うので、BM25 の点は比べない。strict を先にし、tier の中は arm の中の順位の `1 / (60 + rank)`、同点は `vector_id` で並べる。同じ vector は良い方の 1 票だけを残し、内部の取得件数（最大 50）で切ってから dense と融合する。
- code の arm が当たるのは、`tokenizer_kind` が `code` の行だけである。今の取り込みは文書と Wiki を `nat` で書くので、当たるのは `code` で残っている旧い行に限る。全文の trigram の索引は持たない。
- `fusion: dense_only` では arm を引かず、準備状況だけを数える。

### 抜粋の作り方

絞り込みと本文の補完の後、本文が空でない候補（最大 50 件）について作る。

1. 版・バイト数・断片の候補だけを先に読む。
2. keyword の順位、同じなら `vector_id` の順に、原文の合計 1 MiB を割り当てる。入らない候補は飛ばして後ろを見る。
3. 原文を最大 5 件ずつ読み、位置の対応表は 1 件ずつ作る。対応表は保存しない。
4. 版・hash（body・source・raw）・path・バイト数・分かち書きの再計算の一致、断片が一意なこと、サロゲートの境目を確かめて切り出す。抜粋には、元の版と、body・source・raw・excerpt の hash が付く。`start` と `end` は、path + 改行 2 つ + 本文を 1 本の文字列と見た UTF-16 の座標である。

抜粋を作れない候補も結果に残り、従来の本文と `matched_context_fallback` を返す。

| 理由 | 意味 |
|---|---|
| `unprepared`、`stale_source`、`out_of_range` | 全文が無い、今の先頭や索引の版と合わない、上限を超えたか UTF-8 として不正 |
| `no_full_sparse_position`、`code_only_prefix` | 全文はあるが全文の arm に当たっていない（dense だけの候補など）、code の一致だけで位置が無い |
| `source_budget`、`request_budget`、`candidate_limit` | 1 資料の上限、原文の合計、50 件の枠に入らない |
| `source_changed_or_missing`、`version_mismatch` | 読む間に更新か削除があった |
| `missing_source`、`byte_mismatch`、`path_mismatch`、`hash_mismatch`、`segmentation_mismatch` | 保存した全文の照合に落ちた |
| `ambiguous_fragment`、`invalid_span` | 断片が一意でない、原文の範囲に安全に写せない |
| `full_index_unavailable`、`source_read_failed`、`validation_failed`、`missing_base_content` | 索引か原文を読めない、照合の途中で失敗した、従来の本文も空 |

### 準備状況の数え方

`doc_context_coverage` は候補より前の別の `SELECT` で数えるので、同時に更新があると候補と少しずれることがある。`status` は、`full` が `total` と等しければ `complete`、1 件以上なら `partial`、0 件なら `unprepared`、全文の索引を読めなければ `unavailable`（件数は `null`）である。`total` が 0 なら対象の資料が無く、このとき `status` は `complete` になるが、repository 全体の準備が済んだという意味ではない。`total` が 0 でなく候補が 0 件なら、資料はあるが語に一致しなかったことを表す。
