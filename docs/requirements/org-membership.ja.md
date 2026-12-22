# 組織メンバーに限ったサインイン

## 目的

Worker にサインインして索引を読めるのを、1 つの GitHub 組織の active なメンバーだけにする。メンバーでなくなった利用者は、次の refresh で使えなくなるようにする。

## 要求

- **R-1 対象の組織** — 組織は `[vars]` の `LOGIN_ORG` で、未設定か空なら `Liplus-Project`。判定はメンバーかどうかで行い、アカウント名の一覧は持たない。
- **R-2 問い合わせ** — `GET /orgs/{org}/memberships/{login}` を、利用者の token ではなく Worker の GitHub 読み取り token（[Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md)）で問う。`state: "active"` で、かつ応答の利用者の数値 ID がサインインした利用者と一致するときだけメンバーとする。
- **R-3 サインイン時** — `/oauth/callback` で GitHub の利用者を読んだ後、grant を作る前に問う。拒否は code を付けずに client の redirect URI へ戻し、非メンバーと招待中は `error=access_denied`、確認できないときは `error=temporarily_unavailable` を、どちらも client の `state` とともに返す。取得した GitHub の token は保存しない。
- **R-4 refresh 時** — `refresh_token` の grant のたびに、grant を変える前に問う。非メンバーは `400 invalid_grant`、確認できないときは `503 server_error`。どちらも refresh token を回転させず、メンバーに戻れば同じ token で refresh できる。この判定より前に発行した grant も次の refresh から判定する。登録済み client の refresh にも同じ判定をする。
- **R-5 確認できないときは拒否** — `404`、`state: "pending"`、別の利用者 ID、GitHub が受け付けない login は非メンバーとして拒否する。それ以外の status、通信エラー、読めない本文、読み取り credential が無い、インストールトークンを取得できない、`LOGIN_ORG` が組織名として不正なときは、確認できないとして拒否し、原因をログに出す。

## 適用範囲

- Worker の OAuth 認可（[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md)）を通るすべてのサインインと refresh。
- インストールトークンで問うときは App に組織権限 Members: read が要る。`GITHUB_TOKEN` で問うときは、その持ち主が組織メンバーで、token が組織のメンバーシップを読めること。
- 発行済みの access token での MCP 呼び出しは、次の refresh まで判定し直さない（access token の寿命は 1 時間）。login を変えた利用者は、サインインし直すまで拒否される。

## 合格条件

- **R-1** — 既定で `Liplus-Project` が、`LOGIN_ORG` があればその値が問われる。
- **R-2** — サインイン時に既定の組織へ Worker の読み取り token で問い合わせが出る。active で同じ ID のメンバーシップだけが通る。
- **R-3** — 非メンバーと招待中のサインインは code なしの `access_denied`、確認できないときのサインインは拒否される。どの拒否でも、GitHub の token を取得した後で KV の中身が変わらず、token が応答のヘッダーに出ない。
- **R-4** — 発行済みの grant が次の refresh で止まり、grant そのものは変わらない。確認できない refresh は拒否される。登録済み client の refresh にも同じ判定が働く。非メンバーは `invalid_grant`、確認できないときは 503。
- **R-5** — 404 は非メンバー、403・401・500・502、通信エラー、読めない本文は確認不能として扱われる。credential が無い、`LOGIN_ORG` が不正、login がアカウント名でない、インストールトークンを取得できないときは問い合わせを出さずに拒否する。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/org-membership.test.ts` 「defaults to Liplus-Project and takes LOGIN_ORG when set」。
- **R-2** — `src/org-membership.test.ts` 「asks the membership of the configured organization with the Worker's read token」、「admits only an active membership of the same user id」。`src/oauth-cimd.workers.test.ts` 「asks the default organization with the Worker's read token at sign-in」。
- **R-3** — `src/oauth-cimd.workers.test.ts` 「refuses a non-member's sign-in with access_denied and no code」、「refuses a pending invitation as it refuses a non-member」、「refuses sign-in when membership cannot be confirmed」、「stores nothing for a refused sign-in, the GitHub token included」。
- **R-4** — `src/oauth-cimd.workers.test.ts` 「stops an already issued grant at its next refresh, and leaves the grant untouched」、「refuses a refresh when membership cannot be confirmed」、「applies the same check to a registered client's refresh」。`src/org-membership.test.ts` 「answers a non-member's refresh with invalid_grant and an unconfirmed one with 503」。
- **R-5** — `src/org-membership.test.ts` 「reads 404 as not a member」、「reads %i as unconfirmed」（403 / 401 / 500 / 502）、「reads a network failure or an unreadable body as unconfirmed」、「refuses without asking when no read credential is configured」、「refuses without asking when LOGIN_ORG is not an organization name」、「refuses without asking for a login that is not an account name」、「refuses when the App installation token cannot be obtained」。

## 実現

- [src/org-membership.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/org-membership.ts) — 組織の決定とメンバーシップの判定
- [src/oauth.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/oauth.ts) — サインイン時と refresh 時の判定
