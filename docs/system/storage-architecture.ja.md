# 保存の構成

索引と記録がどこに、どの形で入るかをまとめる。何を満たすかは [埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md)、[全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)、[文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md)、[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md)、[検索の利用記録](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.ja.md) が正であり、理由は [検索の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.ja.md) にある。

## 置き場の役割

| 置き場 | 持つ物 | 正本か |
|---|---|---|
| Vectorize（`github-rag-issues`） | 埋め込みと絞り込み用のメタデータ | いいえ |
| D1（`github-rag-fts`） | 埋め込みの入力と同じ本文、FTS5 の索引、関係エッジ、文書の全文 | いいえ |
| Durable Object `IssueStore`（SQLite） | 変更検出の基準、時系列スキャンの行、watermark、feedback memory | feedback memory だけは、ほかに写しが無い |
| KV（`OAUTH_KV`） | OAuth の client・grant・token | ほかに写しが無い |
| GitHub | issue・PR・文書・release・commit・Wiki | はい |

## Vectorize

1 つの index にすべての種類が入る。`bge-m3` の 1024 次元、cosine。

どの vector も `repo`・`number`・`type`・`state`・`labels`（CSV）・`milestone`・`assignees`（CSV）・`updated_at` を持つ。種類ごとに次を足す。

| 種類（`type`） | 足すメタデータ |
|---|---|
| `issue`、`pull_request` | `label_0`〜`label_3`（名前順の先頭 4 つ）、`assignee_0`・`assignee_1` |
| `release` | `tag_name` |
| `doc` | `doc_path` |
| `wiki_doc` | `wiki_path`（slug）、`wiki_extension` |
| `diff` | commit の SHA・日時・author、file の path・状態、blob SHA |
| `issue_comment`、`pr_review`、`pr_review_comment` | 投稿者、コメントか review の ID。行コメントは file の位置も持つ |

メタデータ索引は 1 index に 10 個までで、使い切っている。

- 検索前の絞り込みに使う: `repo`、`type`、`state`、`milestone`、`doc_path`
- 将来の検索前の絞り込みのために置いてある: `label_0`〜`label_3`、`assignee_0`

`assignee_1` は保存して検索後の絞り込みに使うが、索引は持たない。

### vector ID

`{prefix}:{base64url(sha256(NUL で連結した部品))}` で、45〜46 バイトになる（上限は 64 バイト）。同じ ID を Vectorize・D1・グラフ・検索の結果で使うので、dense と sparse の hit を追加の問い合わせなしで突き合わせられる。

| prefix | 種類 | prefix | 種類 |
|---|---|---|---|
| `i` | issue / PR | `c` | commit diff の 1 file |
| `r` | release | `ic` | issue / PR のコメント |
| `d` | 文書 | `pv` | PR の review |
| `w` | Wiki のページ | `pc` | PR の行コメント |

移行前の文書は平文の `{repo}#doc-{path}` を ID にしていた。今の削除の経路はどれも今の ID を計算するので、旧 ID の vector には届かない。`/admin/purge-legacy-vectors` が path から旧 ID を組み直して消す。旧形式の書き込みは止まっているので残りは増えず、repository ごとに 1 度で済む。

## D1

### `search_docs` と 2 つの FTS5 表

`search_docs` が 1 vector 1 行の正の表で、`vector_id` が一意である。

- `content` は生の本文。再順位付けの入力、保存済み本文の取得、trigram の索引が使う。
- `content_fts` は分かち書きした本文。自然言語側の索引が使う。
- `tokenizer_kind` は `nat` か `code`。行がどちらの FTS5 表に入るかを決める。`diff` だけが `code`。
- `doc_path` は文書の path で、Wiki の行では slug を入れる。

| FTS5 表 | tokenizer | 中身の元 |
|---|---|---|
| `search_docs_nat_fts_v3` | `porter unicode61 remove_diacritics 2` | view `search_docs_nat_content_v3`（`tokenizer_kind = 'nat'` の `content_fts`） |
| `search_docs_code_fts_v2` | trigram | `tokenizer_kind = 'code'` の `content` の view |

守ること:

- 各 FTS5 表の external content は、tokenizer で絞った view にする。表が名乗る行の集合と、実際に索引した行の集合を一致させる。
- 同期は `search_docs` の trigger（追加・削除・更新）が行い、すべての分岐を `tokenizer_kind` で守る。索引していない表に FTS5 の `delete` を送ると、その表が壊れる。
- 表を作り直すときは新しい世代の表を作り、`WHERE tokenizer_kind = ...` で表ごとに入れる。FTS5 の `rebuild` は使わない。
- 旧世代の表（v1 の 2 つと nat v2）は残してあるが、読みも書きもしない。
- マイグレーション 0006 は `content_fts` を `content` の写しで始める。分かち書きは JavaScript の側にしか無いので、既存の行は `/admin/backfill-fts-segments` が書き直す。

コメントと review の識別（`comment_id`・`review_id`）は 0008、文書の path の範囲検索は 0007 が足した。

### 文書の全文

`doc_sparse_sources` が文書・Wiki の全文を 1 資料 1 行（`vector_id` が一意）で持ち、`doc_sparse_fts_v1` が全文を持てた行だけを索引する（マイグレーション 0009）。メタデータの正は `search_docs` のままで、先頭の本文・FTS5 の表・vector は 0009 で変わらない。

| 持つ物 | 列 |
|---|---|
| 元の版と、結び付いた先頭 | `source_version`、`prefix_indexed_at`（先頭を索引した時刻）、`prefix_revision`（先頭の世代） |
| 索引の版 | `index_version`（今は `full-v1`） |
| hash | `source_hash`（文書は blob SHA、Wiki は本文の SHA-256）、`body_hash`、`raw_hash` |
| 全文 | `raw`（path か slug + 改行 2 つ + 本文）、`segmented`（同じ Worker の分かち書き） |
| 大きさ | `raw_bytes`、`segmented_bytes`、`row_bytes`（行の文字列すべての UTF-8 バイト数 + 固定の 256） |
| 状態 | `coverage`（`full` / `out_of_range`）、`reason`、`observed_at` |

- 上限を超えた行は `out_of_range` になり、hash と理由を残して `raw`・`segmented` を空にする。UTF-8 として不正な資料も `out_of_range` になり、版と理由 `invalid_utf8` だけを残して、hash・`raw_bytes`・`segmented_bytes` も空にする。原文を取得できなかった資料には行を作らない。
- `doc_sparse_fts_v1` は `coverage = 'full'` の行だけの view を external content とし、行の追加・更新・削除に trigger で追従する。
- 抜粋の位置の対応表は保存しない。検索のたびに作る。
- 先頭の世代は `search_docs` の `source_revision` が表す。文書・Wiki の行の `repo`・`type`・`doc_path`・`content`・`updated_at`・`indexed_at`・`source_version` を書く `UPDATE` ごとに、trigger が 1 増やす。値が同じ更新でも増え、`source_revision` 自体の更新では増えない。
- 全文の行が今の先頭の物と言えるのは、版・`prefix_indexed_at`・`prefix_revision` が `search_docs` の行と一致するときだけである。先頭の更新と削除では、全文保存が無効のままでも trigger が全文の行と索引を消す。

### `doc_edges`

```sql
doc_edges(src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)
PRIMARY KEY (src_vector_id, dst_vector_id)   -- 索引: dst_vector_id、repo
```

| 書き手 | 端点 | `edge_kind` | `src_slug` / `dst_slug` |
|---|---|---|---|
| `indexWikiEdges`（Wiki のページを索引したとき） | 両端とも Wiki | `mention` | ページの slug |
| `indexIssueEdges`（issue / PR の本文を埋め込んだとき） | 両端とも issue / PR | `similar`・`previously-solved`・`failed-approach`・`supersedes`・`depends-on`・`cites` | `owner/repo#n` |

- `repo` は元の側の repository。相手が別の repository でも変わらない。
- 相手の vector ID は計算で求まるので、相手が未索引でも書ける。
- 書き直しは、その元から出るエッジをすべて消してから入れる。本文から行が消えれば、エッジも消える。
- 削除は `deleteEdgesForVector` で、両向きのエッジを消す。呼ぶのは Wiki のページの削除と、issue / PR の削除の配信である。
- 文書の vector ID は端点にならない。だから文書の削除はエッジを消さない。文書を端点にするなら、文書の削除（cron と push の両方）にエッジの削除を足す。

## `IssueStore`

全 repository で 1 つのインスタンス（名前は `global`）を使う。

| 表 | 主キー | 変更検出の基準 |
|---|---|---|
| `issues` | repository + 番号 | 本文の hash。state・label・milestone・assignee も比べる |
| `releases` | repository + tag | 本文の hash。本文も持つ |
| `docs` | repository + path | blob SHA |
| `wiki_docs` | repository + slug | 本文の hash。当たった拡張子も持つ |
| `diffs` | repository + commit SHA + path | 行があれば索引済み |
| `issue_comments`、`pr_reviews`、`pr_review_comments` | repository + ID | 本文の hash |
| `watermarks` | 面ごとの名前 | [取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md)「watermark の行」 |
| `memory_*` の 6 表 | 利用者 + trace など | [検索 feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.ja.md) |

release 以外の本文は持たない。issue のタイトルは持ち、検索の結果に付ける。

`/recent*` の各経路は、面ごとの時刻の列（`updated_at`・`published_at`・`commit_date`）に半開区間 `[since, until)` を SQL の条件で当て、新しい順、同じ時刻なら主キーの順に `limit` 件まで読む。`after` で指した行の後ろから続けられる。[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md) がこれを使う。

Worker がかつて MCP を提供していた Durable Object の class（`RagMcpAgent`・`RagMcpAgentV2`）は、`wrangler.toml` の `v3` の migration で消してある。export する class は `IssueStore` だけである。

## 削除で消す面

| 消える物 | Vectorize | D1 の行 | エッジ | 記録 |
|---|---|---|---|---|
| issue / PR | 消す | 消す | 消す | ほかがすべて消えたら消す |
| release、コメント、review | 消す | 消す | — | 同上 |
| 文書（cron と push） | 消す | 消す | — | 同上 |
| Wiki のページ | 消す | 消す | 消す | 同上 |
| commit diff | 追記だけで、file を消した commit も残る。使わなくなった repository 名の削除と再索引のときだけ消える | | | |

## 失ったときに戻せる物

| 物 | 戻し方 |
|---|---|
| Vectorize と D1 の索引、`IssueStore` の記録と watermark | GitHub から取り直して作り直せる（`/admin/reset-hashes` の後の cron）。cron の上限の中で進むので時間はかかる |
| 文書の全文 | `search_docs` の行を消すと一緒に消える。GitHub から取り直して `/admin/backfill-doc-sparse` で準備し直せる |
| `mention` エッジ・関係エッジ | 保存済みの本文から `/admin/backfill-edges` で作り直せる |
| feedback memory（`memory_*`） | GitHub には無いので取り直せない |
| KV の OAuth の記録 | 取り直せない。利用者がサインインし直す |
