# 取り込みの構成

GitHub の変更が索引に載るまでの経路と、部品の持ち場をまとめる。何を満たすかは [Webhook 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.ja.md)、[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md)、[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)、[埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md)、[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) が正であり、理由は [取り込みの判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.ja.md) にある。値はコードの定数が正で、ここには 2026-12-29（v0.12.11）の値を書く。

## 経路

```text
webhook（issues・pull_request・release・push・issue_comment・
         pull_request_review・pull_request_review_comment）
   └─ 送信元 IP → 署名 → イベントごとの処理 ─┐
cron  :00 issue / PR → release → 文書         │
      :15 コメントと review                   ├─ src/pipeline/ ─┬─ Workers AI（埋め込み）
      :30 commit diff                         │                 ├─ Vectorize
      :45 Wiki                                │                 ├─ D1（search_docs・doc_edges）
POST /admin/backfill-*  ──────────────────────┘                 └─ IssueStore（記録・watermark）
```

- webhook は速い経路、cron は収束の経路である。両方が同じ項目を処理しても、vector ID と主キーが同じなので上書きになるだけで重複しない。
- `push` は 1 回で文書と diff の両方を更新する。1 commit × N file が N 個の vector になる。
- Wiki には REST API も webhook も無く、`:45` の cron と `/admin/backfill-wiki` だけが扱う。

## cron の振り分け

`handleScheduled` が `controller.cron` で表（`CRON_DISPATCH`）を引く。表に無い式は、ほかの確認や request の前にログを出して終わる。`POLL_REPOS` が空のときと、読み取り用の credential が無いときも、ログを出して終わる。

Wiki 以外の 3 本は、repository を歩く前に App の token を 1 回取る。取れなければ、その 1 回の request で終わる。Wiki は GitHub API を読まないので token を待たない。

歩く順序は `rotateReposForRun` が `scheduledTime` から決める。1 つの面のエラーはログに残り、後ろの面や repository を止めない。

## run 予算

`src/run-budget.ts` の `RunBudget` が 1 回の呼び出しに 1 つある。

| 種別 | 上限（`INVOCATION_LIMITS`） | 予備（`INVOCATION_RESERVE`） | 数える物 |
|---|---|---|---|
| external | 50 | 3 | 外向きの `fetch`（GitHub API、`github.com`、`raw.githubusercontent.com`、App の token）、redirect 1 回ごと、Workers AI の呼び出し |
| internal | 1,000 | 20 | Durable Object の request、Vectorize の呼び出し、D1 の query |
| d1 | 50 | 2 | D1 の query。`batch()` は 1。internal にも数える |

- 仕事を始めるかは、最悪の費用（`Cost`）が残りから予備を引いた量に収まるかで決める（`fits`）。
- 実際の消費は呼び出しの場所で数える。request は `budget.fetch`、それ以外は `meter(env)` と `meterStore` が包んだ binding が数える。
- `Too many subrequests` を受けたら `exhausted` を立て、その後は何も始めない。

最悪の費用（external / internal / d1）:

| 単位 | 費用 | 単位 | 費用 |
|---|---|---|---|
| 一覧の取得 | 1 / 2 / 0 | コメントの埋め込み 1 件 | 1 / 3 / 1 |
| issue・PR 1 件 | 1 / 4 / 2 | 親 1 件のコメントの取得 | 2 / 4 / 1 |
| release 1 件 | 1 / 3 / 1 | commit 1 件の diff（最初の batch まで） | 2 / 3 / 1 |
| 文書 1 件 | 2 / 2 / 1 | Wiki の 1 ページ | 2 / 2 / 3 |
| 文書の削除 1 件 | 0 / 2 / 1 | Wiki の pass を始める（存在確認・列挙・先頭ページ） | 7 / 5 / 4 |
| Wiki の先頭ページ（候補をすべて試す） | 5 / 2 / 3 | Wiki のページの削除 1 件 | 2 / 2 / 3 |

## repository ごとの上限

run 予算とは別に、1 つの repository が run を使い切らないための上限がある。

| 面 | 1 repository・1 run の上限 |
|---|---|
| issue / PR | 取得 2 ページ × 100 件、埋め込み 50 件（`MAX_EMBEDDINGS_PER_RUN`） |
| release | 書き込み 10 件 |
| 文書 | 取得 10 件、削除 5 件 |
| コメント | 一覧の親 20 件、うち取得 10 件、埋め込み 30 件 |
| commit diff | 前進・遡行の各段で commit 5 件と、file 数 `diffFileBudgetPerPhase` |
| Wiki | 取得 20 回（HTTP 試行で数える）、埋め込み 30 件、削除 5 件、削除前の実在確認 15 ページ |

`diffFileBudgetPerPhase(repository 数)` は `max(5, floor((floor(900 / (repository 数 × 2)) − 20) / 3))` で、900 は内部の上限の 90%、20 は commit の取得や一覧など file に依らない分、3 は 1 file の最悪の内部呼び出し（FTS5 の行、構造化ストアの行、batch の按分）である。7 repository で 14 file になる。この上限の中で、残りの D1 query が file 数を、残りの external が batch 数（`maxBatches`）をさらに抑える。

文書の `removed` は消そうとした数で、ETag を据え置く判定の予算の数を兼ねる。push webhook の応答の `deleted` は 3 面すべてが消えた数で、数える物が違う。

## watermark の行

`IssueStore` の `watermarks` は `(repo, last_polled_at, etag)` の 3 列で、面ごとに `repo` 列の名前を変えて使う。`etag` 列の意味は面で違う。

| `repo` 列 | `last_polled_at` | `etag` |
|---|---|---|
| `{repo}` | issue / PR の watermark | 一覧の ETag |
| `releases:{repo}` | 最後に読んだ時刻 | 一覧の ETag |
| `docs:{repo}` | 最後に読んだ時刻 | tree の ETag |
| `comments:{repo}` | 最後に読んだ時刻 | 親の一覧の中の位置（続きの cursor） |
| `diffs:{repo}` | 前進段の watermark | 使わない |
| `diffs_backfill:{repo}` | 遡行段がいまいる commit の日時 | その commit の SHA。履歴を読み終えたら `done:` を前に付ける |
| `wiki:{repo}` | 最後に歩いた時刻 | 最後に試したページの slug（cursor） |
| `wiki-lap:{repo}` | 周回を始めた時刻 | 周回の起点の slug |

`reviews:{repo}` と `review_comments:{repo}` は、今は読み書きする所が無く、消去（`/admin/reset-hashes`、`/admin/purge-repo`）だけが名前を挙げる。

ETag の据え置きは、release と文書では前に保存した ETag を残し、issue / PR では空を保存する。保存した ETag を送って 200 が返ったなら面はもうその ETag と違うので、どちらでも次は 200 になる。release は一覧を毎回すべて読むので watermark を持たず、据え置きだけがやり残しを拾う。コメントは条件付き request を出さず、Wiki の `etag` は HTTP の ETag ではないので、この規則の外にある。

## commit diff

- 前進段は、`(watermark, 開始時刻]` を 1 ページ 100 件で列挙し、古い側から取り込む。GitHub は新しい順にしか返さないので、満杯のページは「古い端が見えていない」ことを表す。
- 遡行段は、`until` に前回の日時を渡して新しい側から遡る。GitHub の `until` はその時刻の commit を含むので、SHA を覚えて飛ばす。
- commit が済んだと数えるのは、詳細の取得が成功し、`processAndUpsertCommitDiff` の `failed` が 0 で、残った file が無いときである。埋め込みと Vectorize の失敗は例外ではなく戻り値で返る。
- 判定は dense の側だけを見る。FTS5 の行や構造化ストアの行の書き込みに失敗してもログに残すだけで、commit を失敗に数えない。
- 途中まで索引した commit は、`GET /diffs` で索引済みの path を読み戻して続ける。file 数が残りの file か batch を超える commit だけが読み戻しを払う。
- 書き込みは `(repo, commit_sha, file_path)` で冪等で、webhook と両段が重なっても害は無い。

## Wiki

1. `{repo}.wiki.git/info/refs` で存在を確かめる。
2. `/{repo}/wiki/_pages` の HTML から slug とリンクの文字を取る。
3. `raw.githubusercontent.com/wiki/{repo}/{name}.{ext}` から本文を取る。

歩く位置・周回の起点・埋め込みの基準は [Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md) の R-5・R-7・R-4 のとおりで、位置と起点は上の 2 行に入る。表は増やしていない。起点は番号ではなく slug の並びで解くので、周回の途中でページが増減してもずれない。削除を見送ってもデータは壊れず、後の run で消える。結果の `orphansDeferred` は、削除の枠からあふれた数ではなく、その run で見るところまで届かなかった候補の数である。

`/admin/backfill-wiki` の各呼び出しは独立した呼び出しなので、それぞれ自分の run 予算を持つ。1 周には `ceil(ページ数 / limit)` 回ほどの呼び出しが要る。

## 文書の全文

文書と Wiki の全文（[保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md)「文書の全文」）を書く経路は 2 つある。何を満たすかは [文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) にある。

**有効にした取り込み**（`DOC_SPARSE_CONTEXT_ENABLED = "true"`）

- 先頭の行と全文の行を 1 つの D1 batch で書き、成功した後で `IssueStore` の記録の版を進める。失敗の拾い方は下の「失敗の残り方」の、文書と Wiki の行のとおり。
- 上限を超えた資料と、原文が UTF-8 として不正な資料は失敗ではなく、処理済みとして記録の版が進む。
- 版は、文書の cron では tree の blob SHA で、Git Blob API から取った原文の hash がそれと一致することを確かめる。push では contents API から取った元のバイト列から blob SHA を計算する。Wiki は、不正なバイトを置き換えた本文の SHA-256 を使う。
- 文書の先頭は、始めの BOM を除いた本文から作り、全文は BOM を含む原文から作る。下の運用者の準備も同じ。
- 無効のときは全文の行も `search_docs.source_version` も書かない。準備済みの資料が更新されると、記録の版だけが進み、`source_version` は前の版のまま残る。

**運用者の準備**（`POST /admin/backfill-doc-sparse`）

1. `search_docs` の行を rowid の順に読み、`IssueStore` の記録と更新時刻が一致することを確かめる。
2. 記録の版が指す原文を取る。文書は Git Blob API、Wiki は記録の拡張子の raw から取る。cron の ETag や「変更なし」の判定は通らない。Wiki は今の本文しか取れないので、過去の版は取り戻せない。
3. 原文の hash が記録の版と一致し、原文から作った先頭が保存済みの先頭と一致することを確かめ、記録をもう一度読む。
4. 計画なら、先頭が読んだときのままかを見るだけで書かない。適用なら、版・本文・種類・repository・path・更新時刻・索引した時刻・`source_revision` がすべて読んだときのままであることを条件に書く（compare-and-swap）。

どれかが一致しない資料は競合として報告する。`search_docs.source_version` が記録の版より古い（空の旧い行を含む）だけなら競合にせず、適用で版を直し、その `UPDATE` が 1 行に効いたときだけ同じ batch で全文を書く。版を直すと `source_revision` が 1 増えて前の全文が消え、新しい全文は増えた後の世代に結ばれる。負ければどちらも 0 行、batch が失敗すればどちらも戻る。

原文は上限付きで読む。Wiki は残りの byte 予算まで、文書は JSON の応答を残り予算 × 1.4 + 4096 バイト（base64 と外側の分）まで読み、decode した後に残り予算と比べる。有効にした取り込みの側には取得の上限が無く、保存の上限だけが効く。

## 埋め込みの batch

`src/pipeline/embedding.ts` が commit の file を batch に分ける。

- 1 batch の費用は「入力の件数 × その batch で最長の入力」。1 入力の長さは UTF-8 のバイト数に `TOKEN_OVERHEAD_PER_INPUT`（3）を足した値。上限は `WORKERS_AI_BATCH_CONTEXT_LIMIT`（60000）で、ちょうどは許す。
- 1 入力は `MAX_EMBEDDING_INPUT_CHARS`（8000 文字）で切るので、最大 24,000 バイトである。2 × 24,003 = 48,006 が上限に収まり、1 batch は最低 2 file を持つ。1 file を 3 と数える見積もりはこの下限に立つ。
- 順序は渡された順のまま。呼び出し側は、返った境界で file とメタデータの配列を切り、位置で vector と対応させる。
- 1 batch は Workers AI 1 回と `VECTORIZE.upsert` 1 回を使う。

## 失敗の残り方

| 起きたこと | 残る形 | 拾う物 |
|---|---|---|
| issue / PR・release・コメントの埋め込みの失敗 | 記録の本文 hash が空になる | watermark か ETag の据え置き、コメントの次の周 |
| release の件数の上限での見送り | 記録が空の本文 hash で入る | 一覧の ETag の据え置き |
| run 予算での見送り | 何も書かない | watermark・ETag・cursor が進まない |
| diff の埋め込みか Vectorize の失敗 | その file の記録が無い | watermark がその commit の手前に留まる |
| 文書の埋め込みか FTS5 の失敗 | 記録の blob SHA が進まない | tree の ETag の据え置き |
| Wiki の埋め込みか FTS5 の失敗 | 記録の本文 hash が進まない | 次の周回 |
| issue / PR・release・コメント・diff の FTS5 の失敗 | vector と記録は入り、FTS5 の行が無い | 自動では拾わない。issue / PR は `/admin/backfill-issue-index` が拾う |
| メタデータだけの更新の失敗 | 記録が古いまま残る | 次の poll か配信 |
| 削除の一部の失敗 | 記録が残る | 文書と Wiki は次の run。webhook の削除は 503 を返し、同じ配信の送り直しで完了する |

GitHub で消えた issue・release・コメントは、webhook の削除の配信だけが索引から消す。cron は、この 3 種類の消えた項目を探さない。

## 取りこぼしの修復

[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) の endpoint は cron と別の呼び出しで動き、同じ run 予算の型を使わない物もある。欠けた issue / PR の探索は、issue 番号が 1 から最大まで密に並ぶことを使い、番号を cursor にする。state の修復は、dense の側を既存の値のまま `state` だけ替えて書き直し、埋め込みを作らない。
