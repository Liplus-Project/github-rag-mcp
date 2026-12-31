# 文書の全文索引と一致箇所（`doc_context: matched`）

## 目的

取り込み上限（8000 文字）より後ろにある文書・Wiki の記述も語の一致で見つけられるようにし、一致した箇所の原文を検証済みの抜粋として返す。既定の検索と取り込みは変えない。

データの持ち方は [保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md)「文書の全文」、書き込みの流れは [取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md)「文書の全文」、検索の流れは [検索の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.ja.md)「一致箇所の抜粋」、運用者の手順は [導入手順](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#docwiki-全文-sparse-準備) にある。理由は [取り込みの判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.ja.md) と [検索の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.ja.md) にある。

## 要求

- **R-1 既定は無効** — 取り込み時の全文保存は `DOC_SPARSE_CONTEXT_ENABLED`（省略時 false）で有効にする。false のときは全文の生成・取得・追加の D1 呼び出しを行わず、全文用の表（マイグレーション 0009）にも触れない。先頭 8000 文字の索引、1 資料 1 vector、本文の取得、関係グラフは変えない。
- **R-2 全文の保存** — 文書・Wiki ごとに、path（Wiki は slug）+ 改行 2 つ + 本文を全文として、版（文書は blob SHA、Wiki は本文の SHA-256）・hash・バイト数とともに保存し、独立した全文の FTS に索引する。文書の先頭にある BOM は、全文には残し、索引の先頭と埋め込みの入力には、全文保存が無効のときと同じく含めない。原文 256 KiB・分かち書き後 512 KiB・行全体 1 MiB を超えるものは `out_of_range` として先頭だけの扱いにする。原文が UTF-8 として不正な資料も、理由 `invalid_utf8` を付けて同じ扱いにする。先頭は、全文保存が無効のときと同じく不正なバイトを置き換えて索引し、全文・hash・大きさは保存しない。版は cron が比べる物と同じで、文書は元のバイト列から確かめた blob SHA、Wiki は置き換えた本文の SHA-256。有効時の取り込みは、先頭と全文を 1 つの D1 batch で書いてから構造化ストアの版を進め、失敗したら版を進めない。
- **R-3 版の一貫性** — 先頭の更新は古い全文を無効にし、削除は全文と全文の FTS を消す。先頭の更新と全文の準備が競合したときは、版と先頭の内容を比べて書き込む（compare-and-swap）ことで上書きを防ぐ。全文保存が無効のまま取り込まれて索引の行の版だけが古く残った資料は、今の原文と保存済みの先頭が一致することを確かめた上で、準備の経路が版を直し、同じ batch で全文を結ぶ。途中で先頭が変わるか書き込みに失敗したら、版も全文も変えない。
- **R-4 準備の operator 経路** — `POST /admin/backfill-doc-sparse?repo=owner/repo&type=doc|wiki_doc` は既定で計画だけを返し、`apply=true` のときだけ書く。`limit` は既定 5・最大 10、`max_bytes` は既定・最大 1 MiB、`cursor` は `search_docs` の rowid。GitHub から原文を取り、版の hash を確かめてから保存し、埋め込みは呼ばない。同じ版で準備済みの資料は飛ばし、`force=true` なら判定し直す。再試行できるエラーと残り予算不足では cursor をその資料の手前に留める。欠損と競合は報告して次へ進む。UTF-8 として不正な資料も、`out_of_range` として報告して次へ進む。まだ何も読んでいない予算でも原文が収まらない資料は、確かめられない競合として報告し、cursor をその後ろへ進めて残りの取得を止める。`POST /admin/doc-sparse-stats` は準備状況の件数を返す。どちらも Worker secret と `ADMIN_TOKEN` ヘッダの完全一致で認証し、secret が未設定・空なら 401 を返す。
- **R-5 一致の検索** — `doc_context: matched` は空でない `query` と `type: doc` / `wiki_doc` のときだけ受け付ける。取り込み時の全文保存が無効でも、準備済みの資料は引ける。共通の絞り込みを件数で切る前に適用し、準備済みの資料は全文の FTS、それ以外は先頭の FTS で引く。strict を relaxed より先にし、各集団の順位を同じ RRF 定数で合わせ、同じ vector は 1 票とする。`doc_context` を省くか `prefix` のときは従来の検索のまま。
- **R-6 準備状況の報告** — 応答の `doc_context_coverage` は、語の一致より前の対象全体の件数（total・full・prefix_only・unprepared・out_of_range・stale）と status（complete / partial / unprepared / unavailable）を持つ。
- **R-7 一致箇所の抜粋** — 候補（最大 50 件）について、保存した原文の連続した範囲（最大 1400 UTF-16 単位）を、版・hash・分かち書き・一意な断片・サロゲートの境目を確かめた上で `matched_context` として返し、同じ文字列を再順位付けの入力にする。`rerank: false` のときや候補が 1 件のときも抜粋を返す。確かめられないときは資料を残し、従来の本文と理由（`matched_context_fallback`）を返す。読み取りの予算は原文合計 1 MiB、1 資料あたり原文 256 KiB・分かち書き後 512 KiB・行 1 MiB。
- **R-8 全文が読めないとき** — 全文の FTS の読み取りが失敗したら status を `unavailable` にし、準備済みの資料も含めて従来の先頭の候補で返す。

## 適用範囲

- operator 経路と全文保存の有効化には、マイグレーション 0009 の適用が要る。0009 が無くても既定の取り込みと検索は動く。
- 準備していない資料の後半は検索できない。予算は工学的な初期値で、実行環境の CPU・heap に収まることの証明ではない。
- `matched_context` は索引の原文で、`include_content` の最新本文とは別の欄。

## 合格条件

- **R-1** — 0009 を適用していない状態で、既定の取り込みと検索が使える。既定では全文の行ができない。
- **R-2** — 日本語と CRLF の本文の原文・hash・分かち書きが保たれる。UTF-8 の境界ちょうどは受け付け、次の 1 バイトで範囲外になる。範囲外の資料は全文の FTS に入らない。UTF-8 として不正な資料は、cron でも push でも理由の付いた先頭だけの扱いになり、次の cron は文書を取り直さず、Wiki のページを埋め込み直さない。正しい資料の原文は、BOM と CRLF も含めてそのまま保たれる。BOM のある文書の先頭・埋め込みの入力・版は、全文保存の有効・無効と cron・push のどれでも同じで、次の cron は取り直さない。全文は D1 の成功後にだけストアを進める。後半だけにある語で資料が 1 行として見つかり、先頭の候補は変わらない。
- **R-3** — 先頭の更新・削除の後、古い snapshot からの書き込みが拒否され、古い全文が無効になる。同じ batch の失敗で先頭の変更が戻る。版だけが古い資料は、計画では版の修復の予定が返るだけで何も変わらず、適用で版と全文がそろう。修復の途中で先頭が更新・削除されるか batch が失敗すると、版も全文も書かれない。
- **R-4** — 認証の無い呼び出しと不正な範囲は拒否される。計画は書かず、適用の再実行は何も増やさない。`force=true` では準備済みの資料も判定し直される。並行した更新は上書きせずに競合として報告する。残り予算で見送った資料は次の呼び出しで再試行され、再試行できるエラーでは cursor が留まる。欠損・競合・UTF-8 として不正な資料の後は次の資料へ進む。UTF-8 として不正な資料は、適用の再実行で準備済みとして飛ばされる。全文保存が無効のまま取り込まれた BOM のある文書は、先頭を変えずに準備できる。SHA が一致しない blob は競合、壊れた base64 は再試行できるエラーのまま。始めの予算に収まらない資料は、理由の付いた競合になり、大きさや hash を作り出さず、cursor がその後ろへ進む。原文は App のインストールトークンで読み、管理認証は `ADMIN_TOKEN` で行う。stats は、指定した repository と種類の資料だけを準備状況ごとに数える。取得できない Wiki の履歴や hash を作り出さない。
- **R-5** — 全文保存が無効のままでも後半の語で資料が見つかり、省略・`prefix` の結果は変わらない。strict が relaxed より先で、同点は安定し、1 資料 1 票。
- **R-6** — 準備が一部だけの範囲で、語の一致より前の対象全体が数えられる。
- **R-7** — 返る抜粋が、BOM のある文書でも、保存した原文の UTF-16 範囲と一致し、Unicode・重複した断片・分かち書き・path・hash・版の不一致では抜粋を返さず理由を返す。`rerank: false` で候補が 1 件でも抜粋が付く。大きい候補は飛ばして後続を扱い、原文の読み取りは 5 件ずつ、合計 50 件まで。
- **R-8** — 全文の問い合わせや schema が失敗しても先頭の候補がすべて残り、`unavailable` が返る。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${type}` は `doc` / `wiki_doc`、`${first}` は `cron` / `push`、`${kind}`（BOM のテスト）は `one BOM` / `two BOMs`、`${route}` は `cron` / `push` / `wiki`、`${kind}`（cursor のテスト）は `store-missing` / `source-missing` / `conflict`、`${race}` は競合の種類（`same-fields-C`、`same-fields-C-plan`、`delete`、`batch-failure`）に展開される。

- **R-1** — `src/doc-sparse.workers.test.ts` 「keeps default-off doc/wiki ingest and retrieval usable before migration 0009」、「writes full doc/wiki and advances store only after D1 success; default off adds no owner」、「leaves ${route} ingest as it was while full text is off」。
- **R-2** — `src/doc-sparse.test.ts` 全件。`src/doc-sparse.workers.test.ts` 「indexes the tail independently, remains one row, leaves prefix candidates unchanged」、「keeps out-of-range owners out of FTS and removes owners on repo-wide delete」、「writes full doc/wiki and advances store only after D1 success; default off adds no owner」、「indexes the prefix of a doc through ${first} and does not fetch it again on the next cron」、「indexes the prefix of a wiki page through cron, with the version the next cron and preparation compare」、「keeps the exact original of a valid doc with a BOM and CRLF」、「indexes the same prefix of a doc with ${kind} through ${first} with full text on and off, and does not fetch it again」。
- **R-3** — `src/doc-sparse.workers.test.ts` 「rejects stale snapshots after prefix update/delete and invalidates the old full row」、「rolls prefix changes back when the same D1 batch fails」、「refuses/rolls back ${race} during version repair for ${type}」、「reconciles prepared A then default-off B before enable for ${type}」。
- **R-4** — `src/doc-sparse.workers.test.ts` 「requires operator authentication and rejects invalid/broad scopes」、「plans without writes, applies a legacy prefix without embedding, and skips a rerun」、「reports a concurrent update as conflict without overwriting it」、「resumes a source deferred by the remaining byte budget rather than skipping it」、「retains the cursor at retryable errors and resumes from the same source」、「reads blobs with the App installation token while admin auth uses ADMIN_TOKEN」、「does not invent wiki history or hashes when the bounded reader cannot acquire it」、「reports the preparation counts of the requested repository and type only」（stats の応答）、「prepares the sources after an invalid ${type} and skips it on a rerun」、「keeps a wrong blob version a conflict and broken base64 a retryable error」、「is prepared under the version cron recorded」（BOM のある Wiki のページ）、「prepares a doc with ${kind} that ${first} ingested while full text was off」、「judges a prepared source again with force=true」、「moves past a ${kind} source to the next one」、「moves past a source that does not fit the initial budget and stops fetching」。
- **R-5** — `src/matched-context.workers.test.ts` 「finds the tail with flag false, preserves prefix/default and returns exact indexed UTF16 slice」、「ranks strict before relaxed across both corpora, with stable ties and one sparse vote」、「retains legacy trigram prefix evidence for both prepared and unprepared doc owners」、「supports wiki, dense-only fallback and exact model text, and rejects incompatible modes」。
- **R-6** — `src/matched-context.workers.test.ts` 「splits partial preparation, scopes metadata before LIMIT, and reports all scope rows before term matching」。
- **R-7** — `src/matched-context.workers.test.ts` 「finds the tail with flag false, preserves prefix/default and returns exact indexed UTF16 slice」、「validates Unicode, duplicate fragments, segmentation, path/hash/version and span guards」、「rejects update/delete races, unknown position, stale owners and raw read failure without losing candidates」、「skips large candidates, respects cumulative raw budget, batches five and caps selected raw reads at 50」、「allocates raw by sparse keyword rank and vector ties after the fusion candidate cap」。BOM のある文書の抜粋は、R-2 と R-4 の BOM のテストで確かめる。
- **R-8** — `src/matched-context.workers.test.ts` 「keeps every prefix owner if full query/schema fails and exposes unavailable」。

## 実現

- [src/doc-sparse.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/doc-sparse.ts) — 全文の組み立てと上限
- [src/backfill-doc-sparse.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-doc-sparse.ts) — operator 経路
- [src/matched-context.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/matched-context.ts) — 一致の検索と抜粋の検証
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — 全文と先頭の FTS の検索
- [migrations/0009_doc_sparse_sources.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0009_doc_sparse_sources.sql) — 全文の表
