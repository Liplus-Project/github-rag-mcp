# Worker の GitHub 読み取り

## 目的

Worker 自身が GitHub を読む経路（cron、push webhook、管理 endpoint、`search` の文書の本文）を、個人ではなく組織に属する token で動かし、個人アカウントが使えなくなっても索引が止まらないようにする。

## 要求

- **R-1 インストールトークン** — `GITHUB_APP_PRIVATE_KEY` が登録されていれば、Worker は組織所有の GitHub App の JWT（RS256）に署名し、`POST /app/installations/{GITHUB_APP_INSTALLATION_ID}/access_tokens` でインストールトークンに交換して読む。JWT の有効期間は GitHub の 10 分の上限に収め、時計のずれを見込む。鍵は PKCS#1・PKCS#8 の PEM をそのまま使える。
- **R-2 鍵が無いとき** — 鍵が未登録なら、`GITHUB_TOKEN` で読み、token の request を出さない。
- **R-3 取得できないとき** — 鍵が登録されていて token を取得できない（空や読めない鍵、ID の欠落を含む）ときは、エラーをログに出し、その読み取りを失敗させる。`GITHUB_TOKEN` へ切り替えない。cron はどの repository にも進まずに終わり、push webhook と管理呼び出しは読み取り単位で失敗する。`search` は成功し、文書に読めなかった印を付ける（[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md) R-7）。読み取り用の credential が何も無いときも、cron は何もせず終わる。
- **R-4 使い回し** — token は isolate のメモリにだけ置き、失効の 5 分前まで使い回す。鍵や App が変わったら使い回さない。失敗の後は次の読み取りで取り直す。KV・D1・Durable Object・ログ・応答には書かない。
- **R-5 予算への算入** — token の request は run 予算の外向き request として数える（[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-2）。成功する request は 1 回の呼び出しあたり最大 1 回。キャッシュから使った token は数えない。
- **R-6 使う経路と使わない経路** — MCP ツールの GitHub 読み取り（`include_content` の文書の本文）も、サインインした利用者の OAuth token ではなく、この token で読む。Wiki の cron は GitHub API を読まないので token を求めない。管理 endpoint の認証には `ADMIN_TOKEN` を使い、これは GitHub の読み取りには使わない（[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) R-1）。

## 適用範囲

- 組織に GitHub App を作り、対象 repository にインストールしたデプロイ。`GITHUB_APP_ID` と `GITHUB_APP_INSTALLATION_ID` は `[vars]`、`GITHUB_APP_PRIVATE_KEY` は Worker secret に置く。
- GitHub は一覧に `Vary: Authorization` を返すため、token が変わると保存した ETag が一致せず、304 の代わりに通常の応答になることがある。予算は通常の応答で数えるので、取り込みの正しさは変わらない。

## 合格条件

- **R-1** — 鍵を登録すると、各経路が 1 回の token request で得たインストールトークンで読む。JWT が 10 分の上限内にある。
- **R-2** — 鍵が無いとき、各経路が `GITHUB_TOKEN` で読み、token の request が出ない。
- **R-3** — token を取得できないとき、各経路が何も読まない。`GITHUB_TOKEN` も鍵も無いとき、cron は止まる。App だけで cron が動く。
- **R-4** — 失効の 5 分前まで同じ token が使われ、鍵や App を変えると取り直す。失敗の後は再び request が出る。どの経路でも、KV・D1・Vectorize・Durable Object・model に渡す値、ログ、戻り値に、token も JWT も鍵も現れない。GitHub の読み取りが失敗したときも同じ。
- **R-5** — 読み取りのたびに token を取り直す状況でも、token の request が数えられる。キャッシュ済みの token は数えない。
- **R-6** — `search` が文書をこの token で読む。Wiki の cron は使える App が無くても動き、token の request を出さない。`GITHUB_TOKEN` は鍵の無い時の読み取りにだけ使われる。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/github-app-auth.test.ts` 「stays inside GitHub's 10-minute limit and tolerates clock skew」、「exchanges an App JWT for the installation's token」、「%s reads with the installation token from one token request」。
- **R-2** — `src/github-app-auth.test.ts` 「returns GITHUB_TOKEN and makes no request」、「%s keeps reading with GITHUB_TOKEN while no key is registered」。
- **R-3** — `src/github-app-auth.test.ts` 「%s reads nothing when the token cannot be obtained」、「cron runs on the App alone, and stops when no credential is configured」。
- **R-4** — `src/github-app-auth.test.ts` 「reuses the token until five minutes before it expires」、「does not reuse a token across a changed key or App」、「asks again after a failure」、「%s puts the installation token in no store, log or answer」。
- **R-5** — `src/run-budget.test.ts` 「counts the App token request, and not a cached token」、「counts token requests, even when every read renews the token」。
- **R-6** — `src/hybrid-search.workers.test.ts` 「reads docs with the Worker's read token and wiki pages with none」、「marks docs, and still reads wiki pages, when no token can be obtained」（R-3 も）。`src/github-app-auth.test.ts` 「wiki cron makes no token request and runs without a usable App」、「leave env.GITHUB_TOKEN to the fallback mode」。

テスト名中の `%s` は `light cron` / `comments cron` / `diffs cron` / `push webhook` / `purge-legacy` / `backfill-issue-state` / `backfill-issue-index` に展開される。

## 実現

- [src/github-app-auth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/github-app-auth.ts) — JWT の署名、token の取得と使い回し
- [src/run-budget.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/run-budget.ts) — token request の算入
- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — cron の読み取り
- [src/webhook.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/webhook.ts) — push webhook の読み取り
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — `search` の文書の本文の読み取り
