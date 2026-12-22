# ブリッジの認証（ローカル OAuth クライアント）

## 目的

利用者の端末で動くブリッジが、ブラウザーでのサインインを最小限にしながら Worker の access token を取得・更新し、複数のブリッジのプロセスが同じ端末で動いても互いを壊さないようにする。

## 要求

- **R-1 client の選び方** — Worker のメタデータが `client_id_metadata_document_supported: true` を示し、`issuer` が https なら、ブラウザーを開く前にその認可要求を redirect を追わずに 1 回送る。`302` が返れば Worker の文書（[Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md) R-2）を `client_id` に使う。それ以外の応答やエラー、広告の無いサーバーでは、Dynamic Client Registration と `oauth-client.json` に戻る。文書を使っても `oauth-client.json` は書き換えない。
- **R-2 登録の再利用** — キャッシュした登録は、その redirect URI の集合が今回の flow で要る localhost の callback URI をすべて含むときだけ再利用する。含まない、または形が壊れているときは、認可の前に登録を置き換える。
- **R-3 共有の token ファイル** — credential を取得するたびに共有の token ファイルを読み、別のプロセスが保存した更新を取り込む。有効な既存の credential はブラウザーを開かずに使う。token と登録は、完成したファイルで原子的に置き換える。
- **R-4 無効な token を使い直さない** — 401 か refresh の失敗で無効と分かった token を、メモリからもディスクからも使い直さない。401 は、送った bearer を無効にした上で黙って refresh を試みる。refresh が同じ無効な token を返したときも使わない。それより新しい token は拒否しない。refresh の失敗中や request 中に別のプロセスが保存した token は、上書きせずに使う。
- **R-5 refresh の client** — 新しい token の記録は発行時の `client_id` を持ち、refresh はその ID で行う。別のプロセスが共有の登録を置き換えても変わらない。`client_id` の無い古い記録は共有の登録を使う。登録済み client の token は登録済み client のまま refresh し、refresh できなくなったら次の認可で client の選び方（R-1）をやり直す。文書の token がサーバーの広告停止で拒否されたら登録に戻る。
- **R-6 1 つの認可の共有** — 同時の呼び出しは 1 つのブラウザーの flow を共有し、待っている呼び出しは速やかに戻る。後続の呼び出しは、その flow の完了・失敗・5 分の timeout を観測できる。timeout の後の呼び出しは新しい flow を始める。未処理の Promise rejection を起こさない。
- **R-7 成功表示と秘匿** — callback の画面の成功表示は、token の交換と保存が成功した後に出す。交換や保存の失敗、壊れた応答では成功を表示せず、次の呼び出しがその失敗を観測できる。不正な `state` では flow を完了させない。エラーとログには token・code・state・verifier・認可 URL を含めない。listener の起動や登録の準備の失敗では listener を閉じ、再試行できる。

## 適用範囲

- `mcp-server/` の npx ブリッジ（Claude Desktop・Claude Code などから stdio で起動する）。
- MCP のプロトコルと検索の意味は変えない。

## 合格条件

- **R-1** — 広告のあるサーバーで文書が登録の代わりに使われ、refresh もその client ID を保つ。事前確認は実際の認可要求で、redirect を追わない。事前確認の失敗や想定外の応答では登録に移る。広告の無いサーバーでは事前確認をしない。
- **R-2** — 要る redirect URI をすべて含む登録（上位集合を含む）は再利用され、別の port の古い登録、1 つでも欠ける登録、壊れた登録は置き換えられる。
- **R-3** — 有効な既存の credential と、別プロセスが更新したファイルがブラウザーなしで使われる。token と登録のファイルは、書き終えた別のファイルとの入れ替えで更新され、入れ替えの直前まで元の内容が読める。入れ替えに失敗しても元の内容が残り、一時ファイルを残さない。
- **R-4** — 401 の後、同じディスクの token が除かれ、待機中に別プロセスが置いた token が受け入れられる。401 は拒否された token を使い直さずに refresh する。最後の再試行で送った bearer も無効にされ、新しい token は拒否されない。
- **R-5** — 別プロセスが登録を変えた後も、token を発行した client で refresh する。広告のあるサーバーでも、既存の登録済み token と `client_id` の無い記録はそれぞれの client に残る。
- **R-6** — 同時の呼び出しが 1 つのブラウザーの flow を始め、その flow を待ち続ける。pending の呼び出しが戻った後の timeout は観測されるまで保持され、その後の再試行は新しい flow を始める。refresh の失敗の後に遅れて完了した認可の token が、次の呼び出しで使われる。
- **R-7** — 成功の表示が交換と保存の完了を待つ。遅れた交換の失敗は失敗として表示され、次の呼び出しで観測される。保存の失敗で成功を主張しない。交換中の timeout は失敗を返し、遅れて届いた結果を捨てる。不正な `state` では完了せず、エラーは秘匿される。

## 確認方法

CI テストは `mcp-server/` の `npm test`（`node --test`）で実行する（`.github/workflows/ci.yml`）。テスト名中の `${name}` は、事前確認の失敗の種類（文書の拒否、サーバー側の失敗、redirect の無い応答、到達できない）と、広告の無いメタデータの種類（広告なし、`false`、真偽値でない値、http の issuer、issuer なし）に展開される。

- **R-1** — `mcp-server/test/oauth.test.js` 「an advertised document is used in place of registration, and refresh keeps that client id」、「the probe asks the real authorization request without following its redirect」、「registration takes over when an advertising server ${name}」、「${name} goes straight to registration without a probe」。
- **R-2** — `mcp-server/test/oauth-client-registration.test.js` 全件。
- **R-3** — `mcp-server/test/oauth.test.js` 「valid existing credentials and another process's file update are used without a browser」。`mcp-server/test/oauth-storage.test.js` 全件。
- **R-4** — `mcp-server/test/oauth.test.js` 「401 excludes the same disk token and accepts another process's replacement while pending」、「401 silently refreshes instead of reusing the rejected access token」、「a rejected access token returned again by refresh is not adopted」、「a 401 invalidates the bearer actually sent, including a final retry, without rejecting a newer token」、「an external replacement during refresh failure is used without opening a browser」、「refresh does not overwrite an external replacement saved while the request was in flight」。
- **R-5** — `mcp-server/test/oauth.test.js` 「refresh uses the token's issuing client even after another process changes registration」、「an advertising server leaves an existing registered token on its issuing client」、「an advertising server leaves a record without a client id on the shared registration」、「a registered token that can no longer refresh moves to the document on its next authorization」、「a document token refused after the server stopped advertising falls back to registration」。
- **R-6** — `mcp-server/test/oauth.test.js` 「concurrent calls start one browser flow and keep polling that same flow」、「a timeout after the pending caller returned is retained until observed, then retry starts a new flow」、「failed refresh followed by delayed authorization uses saved token on the next call」、「a pending listener error is retained for the next call」。
- **R-7** — `mcp-server/test/oauth.test.js` 「browser success waits for token exchange and persisted credentials」、「late token exchange failure shows failure and is observed on the next call」、「storage failure does not claim success and safely reaches the next caller」、「timeout during token exchange responds with failure and discards a late exchange result」、「invalid state cannot complete a flow, and authorization errors are sanitized」、「registration setup failure closes the callback listener and allows retry」、「a malformed token exchange cannot display or persist success」、「listener startup failure rejects promptly without an unhandled server error」。

## 実現

- [mcp-server/server/oauth.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/oauth.js) — 認可の flow、token の保存と refresh、client の選び方
- [mcp-server/server/oauth-client-registration.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/oauth-client-registration.js) — 登録の再利用の判定
- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/index.js) — ブリッジの起動と認証の呼び出し
