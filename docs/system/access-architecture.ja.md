# 接続と認証の構成

クライアントが Worker に届くまでの経路と、サインイン・token の持ち場をまとめる。何を満たすかは [MCP 提供面](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.ja.md)、[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md)、[組織メンバーに限ったサインイン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.ja.md)、[ブリッジの認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.ja.md)、[Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md) が正であり、理由は [接続と認証の判断の理由](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/access-decisions.ja.md) にある。

## 経路

```text
MCP クライアント ── stdio（2025 系・SDK v1）── ブリッジ ── HTTPS POST /mcp（2026-07-28）── Worker
                                                 │
                                                 └─ ブラウザー: /oauth/authorize → /oauth/consent
                                                               → GitHub → /oauth/callback → 127.0.0.1
```

- 版 `2026-07-28` は、この repository の 2 つの成果物（Worker とブリッジ）の間だけの約束である。`mcp-server/server.json` が宣言する transport は stdio だけで、Worker へ届く道はブリッジしかない。
- Worker は全員で 1 つのデプロイ、ブリッジは利用者ごとである。Worker の版は一斉に変わり、ブリッジはホストのプロセスを起動し直したときに追いつく。
- ツールの契約は Worker の Zod の schema が正で、`scripts/generate-tool-contracts.mjs` がブリッジに同梱する JSON を作り、`scripts/check-schema-drift.mjs` が CI で 4 つのツールの入れ子の schema・上限・既定値・annotation の一致を見る。

## token と secret

| 物 | 使う所 | 置き場 | 寿命 |
|---|---|---|---|
| Worker の access token | ブリッジ → Worker | ブリッジの token ファイル、Worker の KV | 1 時間 |
| Worker の refresh token | 同上 | 同上 | 30 日 |
| 利用者の GitHub token | サインインのときに誰かを確かめる。その後は使わない | grant の props（KV） | GitHub の決まり |
| App のインストールトークン | cron・push webhook・修復・MCP ツール（`include_content` の文書）の GitHub 読み取り、組織の判定 | isolate のメモリだけ | GitHub が 1 時間。失効の 5 分前まで使う |
| App の JWT | インストールトークンの取得 | 保存しない | 9 分。発行時刻は 60 秒前にする |
| `GITHUB_TOKEN` | 鍵が無いときの読み取り | Worker secret | — |
| `ADMIN_TOKEN` | 管理 endpoint の認証。ほかの物は開けない | Worker secret、呼ぶ側の環境変数 | 入れ替えるまで |
| `GITHUB_WEBHOOK_SECRET` | webhook の署名 | Worker secret | — |
| `GITHUB_CLIENT_SECRET` | GitHub の code の交換、同意の token の鍵 | Worker secret | — |

## 同意の token

| 項目 | 値 |
|---|---|
| 形 | `v1.<base64url の JSON payload>.<"v1.<payload>" の HMAC-SHA256 を base64url>` |
| 鍵 | `GITHUB_CLIENT_SECRET` から HKDF-SHA256。info は `github-rag-mcp oauth state v1` |
| payload | 種類（`consent` か `github`）、ブラウザーの cookie の SHA-256、期限（各段から 10 分）、解析済みの認可要求、`consent` には表示用の client 名 |
| cookie | `__Host-github-rag-mcp-oauth`、32 バイトの乱数、`Secure; HttpOnly; SameSite=Lax; Path=/`、`Max-Age=3600`。段ごとに付け直し、既にある値は使い回す |
| サーバー側の状態 | 無い。サインインが済んで grant を作るまで何も書かない |

`GITHUB_CLIENT_SECRET` を入れ替えると、進行中の flow だけが無効になる。既存の grant・token・登録済み client には関わらない。同意画面は、[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md) R-9 のヘッダーに加えて `X-Content-Type-Options: nosniff` も付ける。

callback は、文書を使う client について CIMD の gate も通る。完了の処理が文書をもう一度取得し、その取得も数えるためである。

## URL 形式の `client_id`（CIMD）の分担

`@cloudflare/workers-oauth-provider`（0.3.3）の `clientIdMetadataDocumentEnabled` を使う。`global_fetch_strictly_public` が無いと、ライブラリは CIMD を広告も受け付けもしない。この flag は Worker のすべての `fetch()` に効き、自分の zone への要求は origin へ直行せず Cloudflare の front door を通る。

| 確かめること | 担当 |
|---|---|
| https で root 以外の path、取得、5 KiB の上限（宣言した長さと実際に読んだ量）、`client_id` と URL の一致、`redirect_uris` が空でないことと検証、`token_endpoint_auth_method` が `none` か `private_key_jwt`、応答ヘッダーまでの 10 秒 | ライブラリ |
| 本文を含む取得全体の 15 秒 | Worker（`withClientMetadataDeadline`）。authorize・callback・token |
| `CF-Connecting-IP` ごとの 1 分 10 回 | Worker（`clientMetadataGate`、`src/rate-limit.ts`） |
| URL の形（userinfo、fragment、dot segment、空白、制御文字、2048 文字、port、host） | Worker（`isFetchableClientIdUrl`） |
| `client_name` があること、認証方式が `none`、`authorization_code` と `code` の宣言 | Worker（`isUsableMetadataClient`）。authorize |
| 失敗の応答を理由によらず同じにする | Worker |
| 同じ文書の後からのサインインで、前の grant を取り消さない（`revokeExistingGrants: false`） | Worker。登録済み client はライブラリの既定のまま |

数えるのは呼び出しで、取得の回数ではない。authorize 1 回で 2 回取得することがあり、`cf.cacheEverything` の命中も見分けられない。

ブリッジ用の文書（`GET /oauth/client-metadata.json`）は Worker 自身が配信し、`Cache-Control: public, max-age=3600` を付ける。ライブラリに手元で解決する hook が無いので、Worker は front door を通って自分の URL を取得する。authorize の側の解決ごとと、token の request ごとに 1 回である。

## ブリッジ

- 記録は `~/.github-rag-mcp/` の `oauth-tokens.json`（token）と `oauth-client.json`（DCR の登録）で、mode 0600、書き終えたファイルで置き換える。
- 接続先は環境変数 `RAG_WORKER_URL` で変えられる。既定は組織の共有の Worker である。
- client の選び方・token の使い回し・1 つの flow の共有は [ブリッジの認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.ja.md) にある。事前の確認の要求は 15 秒で諦め、cookie は受け取って捨てる。同意画面の取り消しは `error=access_denied` で届き、認可の失敗として報告する。
- refresh 中に文書を取得できないと `invalid_client` が返り、ほかの refresh の失敗と同じく新しい browser flow に進む。
