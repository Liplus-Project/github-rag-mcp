# github-rag-mcp

言語: [English](README.md) | 日本語

Cloudflare Workers 上で動く、GitHub の issue / pull request / release / documentation / Wiki page / commit diff / comment 系 検索向け MCP サーバーです。

`github-rag-mcp` は GitHub を AI の shared working memory として扱うために設計されています。会話を丸ごと保存して完全記憶を目指すのではなく、人間にも見える durable artifact から現在の状態を復元しやすくすることを重視します。

[github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp) の検索側カウンターパートとして位置づけています。両者を組み合わせると、AI は次の二つを扱えます。

- いま何が起きたかを push で受け取ること
- 次に必要な状態を hybrid retrieval (dense + sparse) で引き戻すこと

## 破壊的変更: MCP プロトコル版 2026-07-28

このリリースから、Worker は **MCP プロトコル版 2026-07-28 のみ**を提供します。旧版向けの互換レーンは持ちません。

- **このリリースより古いブリッジは動作しなくなります。** 旧ブリッジは `initialize` でセッションを開こうとしますが、Worker はもう応答しません。落ち方は静かです。ブリッジはクラッシュせず、プロトコルエラーをツール出力のテキストとして返します。
- **新しいブリッジを取り込むには Claude Desktop を再起動してください。** ブリッジは `npx` で起動され、`@latest` はプロセス開始時に解決されます。すでに起動している Claude Desktop は、どれだけ新しい版が公開されていても起動時のコピーを保持し続けます。完全に終了してから開き直してください。
- **ブリッジの版を固定していると復旧しません。** MCP クライアント設定でこのリリースより古い版を pin している場合、再起動しても解決しません。まず pin を外す（または進める）必要があります。

Worker とブリッジは同一リリースで出るため、このリリース以降のブリッジであれば設定変更は不要です。

## Memory Model

このプロジェクトは GitHub を AI 作業の visible state store として扱います。

- 完全記憶は目標にしない
- 余計なものを足さない
- 次の正しい行動に必要なものを引かない
- 状態は人間が読める artifact に保存する
- 会話全文の再生ではなく検索で文脈を復元する

詳しくは次を参照してください。

- [docs/1-memory-philosophy.md](docs/1-memory-philosophy.md)
- [docs/1-memory-philosophy.ja.md](docs/1-memory-philosophy.ja.md)

## Architecture

```text
GitHub webhooks + GitHub API
            |
            v
     Cloudflare Worker
     + MCP HTTP surface
     + webhook receiver
     + cron poller (fallback)
     + embedding pipeline
     + hybrid retrieval (dense + sparse + RRF fusion + cross-encoder rerank)
            |
            +--> Vectorize (dense semantic index)
            +--> D1 FTS5 (BM25 sparse index)
            +--> Durable Object / SQLite (structured state store)
            +--> Workers AI BGE-M3 (embeddings)
            +--> Workers AI bge-reranker-base (cross-encoder rerank)
```

- MCP surface は AI クライアント向けの hybrid retrieval と文脈取得ツールを提供します。
- webhook receiver は GitHub 更新をほぼリアルタイムで memory に反映します。
- cron poller は取りこぼし補償と backfill を担います。
- Vectorize は dense 側の semantic embedding を保持します。
- D1 FTS5 は sparse 側の BM25 index を保持し、exact term や識別子クエリを担います。
- cross-encoder reranker は fusion 後の候補を 3 段目として re-score します（クエリごとに切替可能）。
- Durable Object は activity と structured lookup のための状態を保持します。

## Why GitHub

ソフトウェア開発に必要な artifact は、すでに GitHub 上にあります。

- issue は要件と未解決事項
- pull request は実装履歴と review 状態
- docs は固定化された理解
- release は出荷済みの節目

これらを memory surface として使うことで、AI の内部記憶だけに依存せず、引継ぎと監査をしやすくします。

## Installation

次を参照してください。

- [docs/guides/installation.md](docs/guides/installation.md)
- [docs/guides/installation.ja.md](docs/guides/installation.ja.md)

## Versioning

公開する版は、リリース前の PR で commit した版です。release tag はその版と一致しなければなりません。詳細は [リリース成果物の版と公開](docs/requirements/release-packaging.ja.md) を参照してください。

## Requirements

次を参照してください。

- [docs/system/architecture.ja.md](docs/system/architecture.ja.md) — 部品と、機能ごとの要求・構成・理由のページへの対応
- [docs/system/architecture.md](docs/system/architecture.md)
- [docs/requirements/](docs/requirements/) — 機能ごとに 1 ページ（日本語と英語）

## MCP Tools

この MCP サーバーは `search` と3つの非公開 feedback ツールを公開します。意味検索、時系列 activity scan、doc 本文取得、`vector_id` 指定の保存済み本文取得のいずれも `search` のパラメータ経由で扱えます。以前の build で分かれていた `get_issue_context` / `get_doc_content` / `list_recent_activity` は削除され、用途は下記パラメータに吸収されました。

### 非公開 feedback ツール

成功検索は既定で UTC trace を保存し、資料の版を指す `source_id` と現在 activation を返します。`memory_history` で履歴・利用段階・取消し audit を読み、`record_source_use` で selected→validated→used、`record_outcome` で confirmed または receipt を指定した corrected/rolled_back を記録します。検索だけでは used/confirmed になりません。保存不可の結果には trace がなく feedback 不可です。半減期3600秒、activation は各 channel 上限10（total20）、graph strength 上限5です。成功検索に DO request と保存コストが加わります。

識別できない資料が混ざっても正常資料の trace は保存します。`memory_recording` が部分記録の件数・理由を返し、履歴の `settings.memory_recording` に残ります。未解決 row は `feedback_available:false` で source_id を持ちません。全資料未解決は trace を発行せず、正常な0件検索は空 trace を保存します。検証不可の graph path は強化されず、正常な終点資料の利用記録は可能です。検索結果・順序は維持します。

live inline doc/wiki 本文は返した本文の SHA-256 で版を識別し、`github_live` provenance を持ちます。stored fetch と graph 本文は index snapshot の版で、索引 timestamp が同じでも live 本文の変更は別 source_id になります。

[仕様・移行・合成実演](docs/2-feedback-memory.ja.md) を参照してください。0008 を Worker deploy より先に適用し、新 schema JSON を bridge artifact に同梱します。検索品質向上は未評価です。

### `search`

GitHub の issue / pull request / release / documentation / **GitHub Wiki page** / commit diff / comment 系 (issue と PR の top-level comment、PR review 本文、PR インラインレビューコメント) を対象にした統合検索ツールです。

パラメータ集合から、以下の 4 モードが導かれます。

1. **ハイブリッド意味検索 (既定)** — dense BGE-M3 (Vectorize) + sparse BM25 (D1 FTS5) を Reciprocal Rank Fusion (RRF, k=60) で合成し、`@cf/baai/bge-reranker-base` cross-encoder で rerank。自然言語 `query` を渡します。
2. **時系列 activity scan** — `query` を省略または空にし、`sort` を `"updated_desc"` / `"created_desc"` に設定します。`since` / `until` を併用して窓を絞れます。従来の `list_recent_activity` を置き換えます。`[since, until)` の窓は索引側で適用されるので、窓に行があればどれだけ古い窓でも返ります。窓が 1 ページに収まらないときは応答に `truncated: true` が付き、「該当なし」と「読み切れていない」を区別できます。同じ条件に、応答の `next_cursor` を `cursor` として足し、`null` になるまで遡ってください（`created_desc` では遡れず、常に `null` です）。`incomplete: true` は読めなかった取得元があることを示します。このとき `next_cursor` は `null` なので、同じ呼び出しをやり直してください。
3. **doc 本文取得** — `include_content: true` を指定すると、`type="doc"` 結果の本文が GitHub contents API 経由で取得され、該当行の `content` フィールドに inline されます。本文を読めなかった行には、代わりに `content_error`（`reason: "github_status"` と GitHub の `status`、または `reason: "fetch_failed"`）が付きます。API fan-out を抑えるため先頭の数件に絞られます。従来の `get_doc_content` を置き換えます。
4. **保存済み本文の取得** — `vector_ids`（先行する結果が持つ `vector_id`）を渡します。索引済みの全 type がその行の本文を返します——doc だけでなく issue / PR / comment / review / release / diff も対象です。`search` であたりを付けたあと本文を読むための `gh` / grep の一往復が不要になります。D1 から返すので GitHub API は呼びません。返る文字列が何であって何でないかは下記「保存済み本文の取得」を参照してください。

structured filter (`repo` / `path_prefix` / `state` / `labels` / `milestone` / `assignee` / `type`) は、保存済み本文の取得を除くすべてのモードで有効です。`path_prefix` だけは意図的に狭く、`type: "doc"` と組み合わせて repository-relative directory を ranking 前に選びます。保存済み本文の取得では行をサーバが選ぶのではなく呼び出し側が名指しするため、filter は適用しません。

search / scan モードは「1件もマッチしなかったフィルタ」を `filters_unmatched` に載せます (常に存在し、確認できた不一致がなければ `[]`)。`repo` はフルスラッグ `owner/repo` の完全一致なので、短いリポジトリ名を渡すと母集合が空になり、本当にヒットゼロだった場合と同じ形のレスポンスが返ります。このフィールドがその2つを区別します。効くのは多段のエージェンティック検索で、ゼロが正常な中間結果として読まれてしまい、フィルタ不成立が表に出ないまま終わる場面です。

scan モードは候補ゼロかつ取得完了時だけ、時間や他の条件を外して structured store の全取得元で `repo` を確認します。存在する repo でも窓が空の場合があります。プローブ失敗では不一致を追加せず、`[]` は一致の証明ではありません。scan モードは `path_prefix` の不一致を検出しません。

bot (`sender.login` が `[bot]` で終わる) と trim 後 10 文字未満の body は ingest 時点で除外されます。`LGTM` / `+1` / CI ノイズなどは retrieval 面に残りません。

#### パラメータ

| 名前 | 型 | 説明 |
|------|----|------|
| `query` | string (省略可) | 自然言語クエリ。省略または空文字で scan モード。 |
| `repo` | string | repository で絞り込み。フルスラッグ (`owner/repo`) の完全一致。短いリポジトリ名は1件もマッチせず、search / scan モードはそれをレスポンスの `filters_unmatched` に `"repo"` として報告します。 |
| `path_prefix` | string | repository-relative directory prefix で doc を絞り込み。`type: "doc"`、末尾 `/`、UTF-8で64 byte以内が必須。 |
| `doc_context` | `prefix` / `matched` | 既定 prefix。matched は非空 query と doc/wiki_doc が必須、scan/vector_ids はエラー。準備済み全文を検索し、rerank:false でも検証済みの有界 matched_context を返す。coverage は語一致前の scope を数え、未準備の後半は検索できない。live include_content は別欄。[契約](docs/requirements/document-full-text.ja.md)。 |
| `state` | `"open"` / `"closed"` / `"all"` | state で絞り込み (既定 `all`)。 |
| `labels` | string[] | label 名で AND 絞り込み。 |
| `milestone` | string | milestone title で絞り込み。 |
| `assignee` | string | assignee login で絞り込み。 |
| `type` | 下記参照 | type で絞り込み (既定 `all`)。 |
| `top_k` | number | 最大件数 (既定 10、上限 50)。索引の行数ではなく実体の数で数えます。下記「実体単位の集約」参照。 |
| `fusion` | `"rrf"` / `"dense_only"` / `"sparse_only"` | fusion 戦略 (既定 `rrf`)。exact な文字列 (`#N`、数字、SHA 断片、識別子) を探すときは `sparse_only`。省略時に query が literal トークン1個なら、search モードの応答に `sparse_only` を案内する `hint` が付きます (結果は変わりません)。scan モードでは無視。 |
| `rerank` | boolean | cross-encoder rerank (既定 `true`)。scan モードでは無視。 |
| `sort` | `"relevance"` / `"updated_desc"` / `"created_desc"` | 並び順。query ありの既定は `relevance`、query なしの既定は `updated_desc`。時系列指定は ranker score を上書きします。 |
| `since` | ISO 8601 文字列 | `updated_at >= since` の結果だけを残します。scan モードの既定は `until` の 7 日前 (`until` 省略時は現在の 7 日前)。 |
| `until` | ISO 8601 文字列 | `updated_at < until` の結果だけを残します。 |
| `cursor` | string | scan モード専用。前のページの `next_cursor` を、ほかは同じ条件のまま渡すと、次のページを読みます。読めない値と、`query` / `vector_ids` / `sort: "created_desc"` との併用はエラーになります。 |
| `include_content` | boolean | 上位 doc 結果に本文を inline する (既定 `false`)。 |
| `vector_ids` | string[] | 保存済み本文の取得。読み出す行の `vector_id`、1 回あたり最大 50 件。他モードより優先され、指定時は `query` / `sort` と全 filter が無視されます。下記「保存済み本文の取得」参照。 |
| `graph_expand` | boolean | opt-in の GraphRAG 拡張（search モードのみ）。`true` のとき fusion 後の上位結果を seed に関係グラフ（D1 `doc_edges`。wiki の Decision-Structure ページ間の mention エッジと、Issue / PR 本文の `## Related Issues` 行から作る型付きエッジ。型は関係ラベル）を辿り、関連 wiki ページと Issue を `graph_hop` / `graph_from` 付きで別配列 `graph_results` として返す（下記「検索の 2 軸」参照）。既定 `false` は標準ハイブリッドの順位を保つ（グラフを辿らない）。trace metadata は追加される。 |
| `graph_hops` | number | `graph_expand` のグラフ探索深度（1 または 2、既定 1）。`graph_expand` が `false` のときは無視。 |
| `use_memory` | boolean | 既定 false。true は最大200 graph 候補を同 hop 内で learned strength 順にしてから返却上限へ絞る。keyword の score/rank は維持。 |

diff の rerank 入力は sparse・補完候補の両方で、既存の枠内で検証済みの保存 path と patch を長い commit 説明より優先します。境界を検証できない場合と、保存本文が取り込み上限8000文字に達した場合は raw prefix を維持します。再index・追加モデル/GitHub呼び出しは不要で、異なる score や検索品質向上は保証しません。

#### `type` 値

| 値 | 対象 |
|----|------|
| `"issue"` | GitHub issue (title + body)。 |
| `"pull_request"` | pull request 本文 (title + body)。 |
| `"release"` | release notes (name + body)。 |
| `"doc"` | repo の Markdown documentation。 |
| `"wiki_doc"` | GitHub Wiki page。`doc` とは別 surface で同名 page があれば両方検索結果に出る。 |
| `"diff"` | commit の per-file diff (commit message + file path + patch)。 |
| `"issue_comment"` | issue と PR の top-level コメント。 |
| `"pr_review"` | PR レビュー本文 (`APPROVED` / `CHANGES_REQUESTED` / `COMMENTED`)。 |
| `"pr_review_comment"` | PR の per-line インラインレビューコメント。 |
| `"all"` | 上記すべての union (既定)。 |

#### 実体単位の集約

1 つの実体は複数行として索引されます。ファイルは `doc` 行 + それを触った commit の数だけの `diff` 行、issue / PR は本体 + そのコメントやレビュー、という形です。応答を `top_k` 件に切り詰める前にこれらを 1 件へ畳むので、`top_k` はそのまま独立した実体の数になります。畳む基準は「その行が何を指しているか」であって「どの作業がその行を生んだか」ではありません。同一 commit が触った別々のファイルは別々の結果として残り、issue とそれを閉じる PR も別々に残ります。

代表になるのはその group で最上位に来た行です。したがって「いつ変わったか」を問う検索では、現在の版ではなく該当する古い commit diff が返ります。他の行を吸収した結果には `same_entity` フィールドが付き（`count` は自身を含む件数、`others[]` は畳んだ各行の type / URL / 時刻 / score）、畳んだ分は捨てられません。完全な規則は [docs/requirements/entity-aggregation.ja.md](docs/requirements/entity-aggregation.ja.md) を参照してください。

#### 保存済み本文の取得

すべての result 行——および `same_entity.others` の各要素——は `vector_id` を持ちます。この id を `vector_ids` として渡し返すと、索引がその行について保持している本文が返ります。

返るのは索引が持つ**本文の複製**であって、生きているソースそのものではありません。実体は embedding input であり、取り込み時に 8000 文字で truncate されています。inline された文字列自体はどちらであるかを示さないため、応答が示します——top-level に `content_source: "index"` と `content_max_chars`、各行に `content_chars` と `content_truncated`。`content_truncated: true` の行は断片です。末尾が必要なら GitHub から読み直してください。

未知・失効した id は `not_found` に載り、残りの行はそのまま返ります。この部分成功は意図的なものです。`vector_id` は「その結果集合の中で行に到達するための取っ手」であって**永続識別子ではありません**。採番は既に一度移行しているので、保存して後で使うのではなく、そのつど新しい結果から取ってください。

`include_content` とは別軸であり、そちらの挙動は変わりません。doc は完全なファイルが必要なので GitHub からファイル全体を読み直しており、API fan-out を抑えるため件数上限があります。本モードは D1 を読み、上限は渡された id の数です。

id が載るのは search モードの結果だけです。scan モードの行は structured store 由来なので持ちません。id は不透明（`{type 接頭辞}:{base64url sha256}`）です。結果からコピーしてください。手で組み立てないでください。

```json
{
  "vector_ids": [
    "i:d0qhtOi9Lxc4yuMbgbDD1BvcpptqrMWpphGMGw4t79I",
    "ic:kPjVFYzpd5y9Y2RWQ1KstYDZYsSDzmxhqQphaHKHHRU"
  ]
}
```

```json
{
  "count": 2,
  "mode": "fetch",
  "requested": 2,
  "content_source": "index",
  "content_max_chars": 8000,
  "not_found": [],
  "results": [
    {
      "vector_id": "i:d0qhtOi9Lxc4yuMbgbDD1BvcpptqrMWpphGMGw4t79I",
      "repo": "Liplus-Project/github-rag-mcp",
      "type": "issue",
      "state": "open",
      "number": 239,
      "updated_at": "2026-08-14T00:00:00Z",
      "content": "feat(mcp): add vector_ids to search ...",
      "content_chars": 4213,
      "content_truncated": false
    }
  ]
}
```

#### 検索の 2 軸

search モードは 2 つの軸を分けて返します。単一順位への融合は行いません。

| 軸 | フィールド | 軸内順序 | スコア |
|----|-----------|---------|-------|
| キーワード | `results`（件数は `count`） | ランカー順（RRF / rerank / 時刻ソート） | `score` / `dense_score` / `sparse_score` / `rerank_score` |
| 関係性 | `graph_results`（件数は `graph_neighbors`） | `graph_hop` 昇順 | 無し（グラフは関連度の値を持たない） |

`graph_results` は `graph_expand: true` のときだけ現れ、既定の応答にはフィールド自体がありません。各要素は識別情報に加えて `graph_hop`（seed からの距離）と `graph_from`（どの seed から辿り着いたか。Issue / PR なら `owner/repo#n`、wiki ページなら slug）を持ち、スコア系フィールドは意図的に持ちません。関係グラフにエッジ重みが無いため、スコアが無いことは 0 点ではないからです。以前は関係性由来の候補が `score: 0` の行として `results` に混ざっており、ランカーが 0 と評価した候補と区別できませんでした。Issue / PR の行は GitHub の `url` と保存済みのタイトル（無ければ `owner/repo#n`）を持ちます。`record_outcome confirmed` は、検証できた経路ならどちらの由来のエッジも強化します。リポジトリをまたぐ関係も対象です。

消費側の triage 指針は、**両軸に出現＝独立した二経路の一致で最優先**、キーワードのみ＝語の一致、関係性のみ＝語彙は一致しないが構造的に近い、です。

2 つの軸とは別に、search モードは既定で `cited_results` を返します（`fusion: "sparse_only"` のときを除く）。上位の Issue / PR 5 件が本文で引用している Issue / PR のうち、`results` に無いものを 5 件までです。順位は `top_k` で切る前のものを使うので、引用している側が `results` に無いこともあります。各要素は `repo`、`number`、`title`、`type`、`url`、`updated_at`、`cited_by`（引用している Issue / PR。`owner/repo#n`）を持ち、スコアと `source_id` は持ちません。

#### 使用例

特定トピックの意味検索:

```json
{
  "query": "rerank latency budget",
  "repo": "Liplus-Project/github-rag-mcp",
  "top_k": 5
}
```

直近 24 時間の時系列 activity scan:

```json
{
  "sort": "updated_desc",
  "since": "2026-04-22T00:00:00Z",
  "top_k": 20
}
```

意味検索しつつ doc 上位の本文を inline 取得:

```json
{
  "query": "memory philosophy",
  "type": "doc",
  "include_content": true,
  "top_k": 3
}
```

特定トピックに関する過去の PR review 判断を検索:

```json
{
  "query": "rerank threshold tuning",
  "type": "pr_review",
  "top_k": 5
}
```

## Repository Structure

- `src/` — Cloudflare Worker の実装と、そのテスト
  - `src/pipeline/` — 取り込みと embedding の pipeline（資料の種類ごと）
- `mcp-server/` — クライアントを Worker につなぐローカル MCP ブリッジのパッケージ
- `migrations/` — D1 schema の migration
- `docs/` — 要求仕様、各仕様、評価記録、導入手順
- `scripts/` — ツール契約の生成、リリース版数の同期、評価用のスクリプト
- `experiments/` — 評価の固定入力と、記録した結果

## Related

- [Liplus-Project/github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp)
- [Liplus-Project/liplus-language](https://github.com/Liplus-Project/liplus-language)

doc/wiki の全文 sparse source の準備は、既定で無効の運用者向け基盤で、通常の検索からは独立しています。[要求](docs/requirements/document-full-text.ja.md)と[有界の plan/apply 手順](docs/guides/installation.ja.md#docwiki-全文-sparse-準備)を参照してください。運用者による準備と有効化より先に migration 0009 を適用します。既定で無効のままの ingest と検索は、0009 がなくても使えます。

管理 endpoint（`/admin/*`）はすべて、Worker secret `ADMIN_TOKEN` と同じ値を `ADMIN_TOKEN` ヘッダーに要求します（完全一致）。secret が未設定または空なら 401 を返します。`GITHUB_TOKEN` と Authorization bearer の資格情報は受け入れません。[設定手順](docs/guides/installation.ja.md#管理-endpoint-の合言葉)を参照してください。

Worker 自身の GitHub 読み取りは、組織所有の GitHub App の秘密鍵を `GITHUB_APP_PRIVATE_KEY` に登録するとそのインストールトークンを使い、登録するまでは `GITHUB_TOKEN` を使う。手順は[設定手順](docs/guides/installation.ja.md#worker-の-github-読み取り用の-github-app)を参照。
