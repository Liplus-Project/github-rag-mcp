# Worker の OAuth 認可（CIMD と同意画面）

## 目的

MCP クライアントが GitHub App + OAuth 2.1 で Worker にサインインできるようにする。URL 形式の `client_id`（Client ID Metadata Document、CIMD）を受け付け、どの redirect 先に認可を渡すかを利用者自身が画面で確かめてから GitHub へ進むようにする。

## 要求

- **R-1 client の登録方式** — Worker は Dynamic Client Registration（`registration_endpoint`、`/oauth/register`）を残したまま、URL 形式の `client_id` を CIMD として受け付け、`client_id_metadata_document_supported: true` を広告する。登録済み client の解決・grant・refresh は文書を取得せずに従来どおり動く。
- **R-2 ブリッジ用の文書** — Worker は `GET /oauth/client-metadata.json` でブリッジ用の文書を公開する。`client_id` は `<issuer の origin>/oauth/client-metadata.json`、`redirect_uris` は `["http://127.0.0.1/callback"]`（port を書かない）。文書は 5 KiB 以内で、MCP が求めるフィールドを持つ。同じ文書を使う別の利用者・別の端末のサインインで、既存の grant を取り消さない。
- **R-3 取得してよい URL** — 次を満たさない `client_id` の URL は取得しない: https、root 以外の path、userinfo・fragment・dot segment（`%2e` を含む）・空白・制御文字・バックスラッシュを含まない、2048 文字以下、既定の port、host が DNS 名（IP literal・単一ラベル・特殊用途名でない）。callback でも文書を取り直す前に同じ判定をする。
- **R-4 使える文書** — 文書は `client_name` を持ち、`token_endpoint_auth_method` が `none`、`authorization_code` と `code` を宣言していること。文書の中にある URL は取得しない。応答ヘッダーまで 10 秒、本文を含む取得全体で 15 秒を超えたら打ち切る。
- **R-5 一律の拒否** — 文書に関わる失敗は、理由によらず authorize と callback で `400 invalid_client`、token で `401 invalid_client` を返し、説明文は同じにする。
- **R-6 取得回数の上限** — authorize・callback・token の呼び出しを合わせて、`CF-Connecting-IP` ごとに 1 分 10 回までとし、超えたら取得せずに `429` と `Retry-After: 60` を返す。Worker 自身の文書、登録済みの `client_id`、形で拒否した URL は数えない。失敗を記憶せず、直した文書は次の試行で使える。
- **R-7 同意画面** — `GET /oauth/authorize` は有効な要求を GitHub へ送らず、`/oauth/consent` への `302` を返す。client が無い、または登録済み client の redirect URI が未知か未指定なら `400 invalid_request`。同意画面は client 名（client の申告で未確認と明示）、URL 形式の client なら `client_id` の host、redirect URI の host と URI 全体を表示する。loopback の redirect（host が `localhost`、`*.localhost`、`127.0.0.0/8`、`[::1]`）には「このコンピューター上のプログラムに渡る」警告を、web の redirect には host を名指しした警告を、http(s) 以外は scheme を示す。表示する値はすべてエスケープする。`decision=approve` のときだけ GitHub へ進み、それ以外は client の redirect URI に `error=access_denied` と client の `state` を付けて戻し、code を出さない。GET と POST 以外は受け付けない。
- **R-8 ブラウザーへの束縛** — 同意の token と GitHub に渡す `state` は、`GITHUB_CLIENT_SECRET` から導いた鍵で署名し、種類（同意用 / GitHub 用）、ブラウザーの cookie（`__Host-github-rag-mcp-oauth`、`Secure; HttpOnly; SameSite=Lax; Path=/`）の hash、各段から 10 分の期限、解析済みの要求を含める。`GET /oauth/callback` は、同じブラウザーに向けて署名した GitHub 用の `state` だけを受け付け、それ以外は GitHub の code を使う前に `400 Invalid state parameter` で拒否する。サーバー側には完了まで何も書かない。同じブラウザーで並行した flow はどれも完了できる。
- **R-9 画面の保護** — 同意画面は `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`、`X-Frame-Options: DENY`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer` を付けて返す。authorize と同意の redirect にも後ろの 2 つを付ける。
- **R-10 外向きの通信** — CIMD に要る `global_fetch_strictly_public` compatibility flag を有効にする。Worker の外向きの host は GitHub のもの（`api.github.com`、`github.com`、`raw.githubusercontent.com`）と Worker 自身の zone に限る。

## 適用範囲

- Worker の `/oauth/*` を使うすべての MCP クライアント。主な利用者は同梱のブリッジ（[ブリッジの認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.ja.md)）。
- サインインできる利用者は [組織メンバーに限ったサインイン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.ja.md) でさらに絞る。
- 取得回数の上限は isolate ごとで、Workers 全体では一貫しない。全体の上限には Cloudflare の Rate Limiting rule が要る。
- 使っているライブラリの取得は redirect を追い、2xx を成功とし、特殊用途アドレスへ解決される DNS 名を拒否せず、エラーや不正な文書もキャッシュしうる。loopback の redirect URI は任意の port で一致する。これらは残る差分として受け入れる。
- 利用者が攻撃者の host を示した画面で承認すれば、code はそこへ渡る。防御はこの画面である。承認は認可のたびに求める。

## 合格条件

- **R-1** — メタデータに CIMD の広告と DCR の endpoint が両方ある。登録済み client は文書を取得せずに発行・refresh でき、同じ client の再認可で以前の grant が取り消され、文書の経路ができる前の grant も refresh できる。
- **R-2** — ブリッジの文書が公開・キャッシュ可能で自分の URL を名乗り、ephemeral な port で authorize・callback・token・refresh が完了する。別の port は通り、文書に無い host は通らない。ある端末のサインインが別の端末をサインアウトさせない。
- **R-3** — 条件に反する各 URL（http、path なし、userinfo、fragment、dot segment、IP literal、空白など）が取得されずに拒否される。
- **R-4** — 有効な第三者の文書で flow が完了する。loopback 以外の redirect URI は完全一致が要る。本文が終わらない文書は両 endpoint で打ち切られる。文書が名指す URL は取得されない。
- **R-5** — token の request で文書を解決できないとき、authorize と同じ拒否が返る。callback で文書を解決できなくなったときも一律の拒否になる。
- **R-6** — 11 回目の authorize が取得なしに `429` と `Retry-After` を受ける。3 つの endpoint が 1 つの数を共有し、別の呼び出し元には影響しない。数えない 3 種類は数えられない。
- **R-7** — authorize が GitHub ではなく同意画面へ送られ、攻撃者の登録した redirect は攻撃者の host を名指す画面で止まる。キャンセルは code なしの `access_denied` で戻る。markup を仕込んだ client 名がエスケープされる。登録済み client の未知・未指定の redirect URI は 400。
- **R-8** — 改変した要求の `state`、別のブラウザー向けの `state`、同意用の token を `state` の代わりに使ったもの、10 分を過ぎたもの、cookie の無いブラウザーでの画面と決定、改変した同意 token は拒否される。同じブラウザーの 2 つの flow はどちらも完了する。
- **R-9** — 同意画面と、期限切れなどで続けられないときの画面に、4 つのヘッダーが要求どおりの値で付く。authorize の redirect と、承認・キャンセルの redirect に `Cache-Control: no-store` と `Referrer-Policy: no-referrer` が付く。
- **R-10** — `wrangler.toml` に flag があり、`src/` に GitHub 以外の外向き host が現れると CI が失敗する。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/oauth-cimd.workers.test.ts` 「advertises CIMD alongside the unchanged DCR endpoint」、「issues and refreshes through KV alone, without any document fetch」、「still revokes this user's earlier grant for the same client on re-authorization」、「keeps refreshing a grant issued before the document path existed」、「keeps the library's answer for an unknown registered client_id」。
- **R-2** — `src/oauth-cimd.workers.test.ts` 「is served publicly, is cacheable, and names itself」、「completes authorize, callback, token exchange and refresh on an ephemeral port」、「accepts another ephemeral port but no host the document does not declare」、「keeps a login on one machine from signing out another」。`src/client-metadata.test.ts` 「is its own client_id and carries the fields MCP requires」、「declares only the loopback address the bridge listens on, with no port」、「stays within the library's 5 KiB document limit」。
- **R-3** — `src/client-metadata.test.ts` の isFetchableClientIdUrl 群（「accepts %s」、「rejects %s」）、「does not take a registered client_id for a document URL」。
- **R-4** — `src/oauth-cimd.workers.test.ts` 「completes the flow when the document is valid」、「requires an exact match on a non-loopback redirect URI」、「gives up on a document whose body never finishes, on both endpoints」、「fetches no URL the document names」。`src/client-metadata.test.ts` 「accepts a public authorization_code client」ほか isUsableMetadataClient 群、withClientMetadataDeadline 群。
- **R-5** — `src/oauth-cimd.workers.test.ts` 「gives a token request the same refusal when the document cannot be resolved」、「answers uniformly when the document can no longer be resolved at the callback」。
- **R-6** — `src/oauth-cimd.workers.test.ts` の「the limit on fetches a caller can cause」群（「refuses the 11th authorize with 429 and Retry-After, without fetching」ほか 7 件）。`src/rate-limit.test.ts` 全件。
- **R-7** — `src/oauth-cimd.workers.test.ts` 「sends authorize to the consent page with a host-only browser cookie, not to GitHub」、「stops an attacker's registered redirect at a page naming the attacker's host」、「names the client_id host of a document client, and warns on a loopback redirect」、「escapes a client name chosen to inject markup」、「sends a cancel back to the client as access_denied, with no code」、「answers a registered client's unknown or missing redirect URI with 400」、「allows only GET and POST」。`src/consent.test.ts` の describeRedirect 群と escapeHtml 群。
- **R-8** — `src/oauth-cimd.workers.test.ts` 「refuses a signed state whose request was altered」、「refuses a state signed for another browser」、「refuses the consent page's token in place of the GitHub state」、「refuses a state and a consent token past their ten minutes」、「refuses the page and the decision in a browser without the cookie」、「refuses an altered consent token」、「lets two flows in one browser both complete」。`src/consent.test.ts` の signed tokens 群と readBrowserCookie 群。
- **R-9** — `src/oauth-cimd.workers.test.ts` 「serves its pages unframeable, uncached, scriptless and without a referrer」、「keeps the redirects of authorize and of both decisions uncached and without a referrer」。
- **R-10** — `src/client-metadata.test.ts` 「is set in wrangler.toml, without which the library refuses every URL client_id」、「leaves the Worker's outbound calls on GitHub hosts only」。

## 実現

- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — OAuth provider の設定と `/oauth/*` の振り分け
- [src/oauth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/oauth.ts) — authorize・callback・token の処理
- [src/client-metadata.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/client-metadata.ts) — CIMD の URL・文書の判定、ブリッジ用の文書、取得期限
- [src/consent.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/consent.ts) — 同意画面、署名付き token、cookie
- [src/rate-limit.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/rate-limit.ts) — 取得回数の上限
- [wrangler.toml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/wrangler.toml) — CIMD が要する compatibility flag
