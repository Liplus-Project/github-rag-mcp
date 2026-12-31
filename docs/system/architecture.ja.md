# 全体の構成

`github-rag-mcp` が何を持ち、どの部品がどの仕事をするかをまとめる。各機能が何を満たすかは `docs/requirements/` の各ページが正であり、今の形を選んだ理由は `docs/records/` にある。考え方の全体は [Memory Philosophy](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/1-memory-philosophy.ja.md) が持つ。

## 何を取り戻すための物か

GitHub の project state を AI agent が検索・取得できるようにする MCP サーバーである。会話の記録ではなく、次の正しい行動に要る状態を取り戻すことを目的にする。agent は行動するときに、必要な状態の断面を検索で引き戻す。

| GitHub の物 | 保持する状態 |
|---|---|
| issue（本文と label）とコメント | 要件、未解決の事項、判断、task の状態 |
| pull request と review | 実装、review、CI の状態 |
| repository の文書 | 固まった理解 |
| release | 出荷した節目 |
| commit diff | その時どう判断して何を変えたか。削除済みのファイルと `.md` 以外のファイルも含む |
| Wiki | 判断記録などのページ |

- 正本はどれも GitHub の側にあり、人が読める。この仕組みはその索引であって、正本を置き換えない。
- 元の物の意味を変える推測や飾りを足さない。別の agent や別の session が安全に続けるのに要る制約・判断・現在地を落とさない。
- 対になる [github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp) が、変化を知らせる側（push）を担う。この repository は残っている状態を引く側（retrieval）を担う。

## 部品のつながり

```text
MCP クライアント ── stdio ── npx ブリッジ（mcp-server/） ── POST /mcp ─┐
GitHub webhook ── POST /webhooks/github ───────────────────────────────┤
Cron Trigger（毎時 4 本） ─────────────────────────────────────────────┤
人・AI の修復 ── POST /admin/* ────────────────────────────────────────┤
                                                                       v
                         Cloudflare Worker（src/index.ts）
                         MCP サーバー・webhook 受信・cron poller・
                         埋め込みの経路・検索・OAuth provider
                                         |
    +-------------------+----------------+-----------------+----------------------+
    v                   v                v                 v                      v
Vectorize           D1（DB_FTS）     Durable Object    Workers AI             KV（OAUTH_KV）
dense の索引        FTS5 / BM25      IssueStore        bge-m3（埋め込み）     OAuth の client・
1024 次元・cosine   関係エッジ       構造化ストア・    bge-reranker-base      grant・token
                    文書の全文       watermark・       （再順位付け）
                                     feedback memory
```

外向きの通信先は GitHub（`api.github.com`、`github.com`、`raw.githubusercontent.com`）と Worker 自身の zone だけである（[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md) R-10）。

## 部品と持ち場

| 部品 | 持ち場 | 主なコード |
|---|---|---|
| MCP サーバー | 認証済みの request を受け、`search` と feedback のツールを公開し、agent がそのまま使える形で状態を返す | `src/mcp.ts`、`src/search-contract.ts`、`src/memory-contract.ts` |
| webhook 受信 | 署名と送信元を確かめ、変更をすぐ索引へ反映する（速い経路） | `src/webhook.ts`、`src/github-ip.ts` |
| cron poller | 取りこぼし・新しい repository の履歴・一時障害の後を収束させる（遅いが確かな経路） | `src/poller.ts`、`src/run-budget.ts` |
| 埋め込みの経路 | 入力の組み立て、変更の検出、埋め込み、両索引と構造化ストアへの書き込み。webhook・cron・修復が同じ物を使う | `src/pipeline/` |
| Vectorize | dense の検索。正本ではない | — |
| D1 | sparse の検索、保存済み本文、関係エッジ、文書の全文 | `src/fts.ts`、`src/graph.ts`、`src/doc-sparse.ts`、`migrations/` |
| `IssueStore`（Durable Object） | 変更検出の基準、時系列スキャンの元、watermark、feedback memory。全 repository で 1 つのインスタンス | `src/store.ts`、`src/memory.ts` |
| 検索 | dense と sparse の並列検索、融合、再順位付け、集約、関係の軸 | `src/mcp.ts`、`src/rerank.ts`、`src/aggregate.ts`、`src/scan.ts`、`src/fetch.ts`、`src/matched-context.ts` |
| OAuth provider | サインイン、同意画面、組織の判定、token の発行 | `src/index.ts`、`src/oauth.ts`、`src/consent.ts`、`src/client-metadata.ts`、`src/org-membership.ts` |
| GitHub の読み取り | 組織所有の App の token で GitHub を読む | `src/github-app-auth.ts` |
| npx ブリッジ | クライアントとは stdio、Worker とは HTTP で話し、サインインを受け持つ | `mcp-server/` |

詳しい構成は [取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md)、[保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md)、[検索の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.ja.md)、[接続と認証の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.ja.md) に分けてある。

## 機能と部品の対応

| 機能 | 構成のページ | 理由のページ |
|---|---|---|
| [Webhook 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.ja.md)、[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md)、[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)、[埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md)、[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) | [取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md) | [取り込みの判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.ja.md) |
| [全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)、[文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md)、[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md) | [保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md)、[検索の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.ja.md) | [検索の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.ja.md) |
| [検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md)、[再順位付け](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.ja.md)、[同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)、[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)、[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)、[検索の利用記録](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.ja.md) | [検索の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.ja.md) | [検索の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/search-decisions.ja.md) |
| [MCP 提供面](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.ja.md)、[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md)、[組織メンバーに限ったサインイン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.ja.md)、[ブリッジの認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.ja.md)、[Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md) | [接続と認証の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.ja.md) | [接続と認証の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/access-decisions.ja.md) |
| [リリース成果物の版と公開](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.ja.md) | [インストールガイド](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md) | — |

## デプロイの前提

- TypeScript で書いた 1 つの Worker を、組織の全員で共有する。ブリッジは利用者ごとに動く。
- `POLL_REPOS` に並べた複数の repository を 1 つのデプロイで追う。通常の設定の commit で増える。
- D1 の schema は `migrations/` で管理する。番号の 0003 と 0004 は欠番で、使わない。
- 使うのは Workers、Vectorize、D1、Workers AI、Durable Object（SQLite）、KV。managed の AI Search は使わない。
- 導入の手順と設定値は [インストールガイド](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md) にある。

## プラットフォームの制約と受け方

| 制約 | 受け方 |
|---|---|
| 1 回の呼び出しで出せる request の数に上限がある（Workers AI の呼び出しも数える） | 埋め込みを batch にまとめ、run 予算の手前で止める（[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-2） |
| 大きな最初の同期は CPU の上限を超えうる | ページと件数で区切り、watermark と cursor で続きから再開する |
| Durable Object は、デプロイやコードの更新でメモリの内容を失う | 進み具合も記録も SQLite に置く。GitHub から取り直せる物は webhook と cron の両方から取り直せる。取り直せない物は [保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md)「失ったときに戻せる物」にある |
| Workers AI Free は 1 日 10,000 neurons、D1 Free は 1 日の読み書きの行数で止まる。超えるとエラーになり、課金には移らない（2026-12-29 に Cloudflare の料金の文書で確認） | 上限を越えて動き続けることは期待しない。埋め込みに失敗した項目は未完了と分かる形で残り、次の run がやり直す |
| Vectorize Free は、月の検索次元と保存次元に上限がある。超えたときの動きは文書に書かれていない（2026-12-29 に確認） | 同上 |

## 文書と Wiki の鏡

- `docs/` 直下の `*.md` は、GitHub Wiki へ同じ名前で写される。Wiki は `docs/` の鏡で、正本ではない。
- 入れ子の文書（`docs/requirements/`、`docs/system/`、`docs/records/`）は、`docs/wiki/pages.tsv` に書いた名前（`<フォルダー名>-<ファイル名>`）で写される。
- Wiki のサイドバーの上側は `docs/wiki/_Sidebar-head.md` から写す。入れ子のページはすべてここに載せる。
- 入れ子の文書から出るリンクと、入れ子の文書へ向かうリンクは、Wiki からも辿れるよう `https://github.com/Liplus-Project/github-rag-mcp/blob/main/...` の絶対 URL で書く。
- 入れ子の文書を足す・名前を変える・消すときは、同じ PR で `pages.tsv` と `_Sidebar-head.md` を合わせる。
