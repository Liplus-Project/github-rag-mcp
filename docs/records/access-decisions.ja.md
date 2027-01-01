# 接続と認証の判断の理由

MCP の版、サインイン、GitHub の読み取り、ブリッジについて、今の形を選んだ理由と、採らなかった案を残す。何を満たすかは `docs/requirements/`、部品と約束は [接続と認証の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/access-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## MCP の版

要求: [MCP 提供面](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.ja.md)

- **2025 系の互換の経路を持たない。** SDK には stateless の fallback があるが、有効にしない。技術的に誤りだからではなく、保守されない fallback は死んだコードになるからである。外す条件（古い経路に誰も来ない）は観測できるが、見に行く人がいない。壊れることは、minor のリリースと README の知らせで受ける。
- **版を固定した古いブリッジを切り捨てる。** Worker は一斉に変わり、ブリッジはホストの再起動で追いつく。版を固定した利用者は再起動しても戻らない。これは分かった上で受け入れた。
- **ブリッジは版を探らない。** 相手はこの repository の Worker だけである。
- **ブリッジがクライアントに向ける面は 2025 系のまま。** そちらの移行は別の作業にする。
- **`tools/list` を同梱の JSON で答える。** 起動に認証も通信も要らない。名前と enum だけを比べていた検査を、入れ子の schema・上限・既定値・annotation まで広げて、ずれを CI で止める。

## GitHub の読み取り

要求: [Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md)

- **個人ではなく、組織の App の token で読む。** 個人のアカウントが使えなくなっても、索引を止めない。
- **App が使えないときに `GITHUB_TOKEN` へ切り替えない。** 切り替えると、App が壊れたことに気付かないまま個人の token に戻る。
- **token が替わると ETag が一致しないことがある。** 2026-11-30 に、同じ一覧の ETag が token の有無で変わるのを見た。インストールトークンどうしは比べていない。予算はもともと通常の応答で数え、再試行は 304 に依らないので、正しさは変わらない。
- **`include_content` の文書の本文も Worker の token で読む**（[#437](https://github.com/Liplus-Project/github-rag-mcp/issues/437)）。前は、サインインのときに保存した利用者の GitHub token で読んでいた。この token は誰も更新しないので、サインインが有効なまま切れることがある。サインインできるのは組織の active なメンバーだけで、その人は同じ文書の索引の本文（先頭 8000 文字まで）を `vector_ids` で既に読める。読むのも索引にある文書だけである。
- **refresh のときに利用者の GitHub token を更新しない。** GitHub の更新用の token の回転と、失敗したときの扱いが増える。既に切れた grant は、サインインし直すまで直らない。

## 管理 endpoint

要求: [索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) R-1

- **専用の secret `ADMIN_TOKEN` を使う。** 2027-01-01 に人が決めた。管理 endpoint は AI の席が呼ぶので、席が値を持つ。GitHub の token のままでは、漏れたときに GitHub まで届く。専用の値なら、届くのは索引の管理だけになる。GitHub の読み取りは先に App の token へ移っていて、`GITHUB_TOKEN` を席に渡す理由はこの認証だけだった。
- **専用の secret を増やさない原則の、ただ一つの例外である。** 2026-10-13 の判断（[#286](https://github.com/Liplus-Project/github-rag-mcp/issues/286)）は、原則として残る。#286 に理由の詳しい記録は無い。人が例外と認めたのは `ADMIN_TOKEN` だけである（[#429](https://github.com/Liplus-Project/github-rag-mcp/issues/429)）。これを前例にせず、ほかの専用の secret が要るときは、あらためて人に確かめる。
- **`GITHUB_TOKEN` を代わりの経路に残さない。** 通る間は、渡す理由が残る。その代わり、`ADMIN_TOKEN` を登録するまで、管理 endpoint はすべて 401 になる。

## URL 形式の `client_id`（CIMD）

要求: [Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md) R-1〜R-6

- **DCR を残す。** 登録済みの client と、URL の `client_id` を使わないクライアントが動き続ける。
- **ブリッジの文書は Worker が配信する。** repository や GitHub Pages に置く案に比べて、外の設定が要らず、サインインと refresh の途中に外の host が入らず、文書が Worker と同じ版で変わり、自分で立てた Worker でも動く。
- **`redirect_uris` に port を書かない。** ブリッジは `127.0.0.1` の空いた port で待つので、静的な文書に並べられない。RFC 8252 の port の扱いに頼っていて、draft §4.2 の完全一致を文字どおり当てる認可サーバーでは通らない。この文書を使う相手は、配信している Worker だけである。`localhost` の形は送らないので書かない。
- **同じ文書の後からのサインインで grant を取り消さない。** 全員が同じ URL を使うので、取り消すと別の端末がサインアウトする。
- **失敗の理由を返さない。** どの原因でも同じ答えにして、この endpoint を外を調べる道具に使えなくする。既定でない port の URL を取得しないのも同じ理由である。
- **失敗を覚えない。** draft §5.2 が、エラーと不正な文書の cache を禁じている。URL を選ぶ側は path を変えるだけで外せるので、抑えにもならない。
- **取得の回数の上限は isolate ごとで受け入れる。** 多くの IP や isolate に散らした要求は通る。全体で抑えるなら、Cloudflare の Rate Limiting rule が要る。

ライブラリ（0.3.3）の取得には、draft（client-id-metadata-document-02）との差が残る。取得を置き換えない限り塞げない。

| 差 | 今の守り |
|---|---|
| redirect を追い、2xx をすべて成功とする（draft §5 は追うことを禁じ、200 だけを認める） | 文書が元の URL を名乗っていなければ使わない |
| 特殊用途のアドレスへ解決される DNS 名を拒まない（draft §8.6） | `global_fetch_strictly_public` と、後ろに private network が無いこと |
| `cf.cacheEverything` で、エラーや不正な文書も cache しうる | 無い。直した文書の反映が、cache の寿命まで遅れることがある |
| Content-Type を見ない。文書の `client_secret` は拒まずに無視する。`grant_types` を token の endpoint で当てない | authorize で Worker が `none` と `authorization_code` を確かめる |
| loopback の redirect URI は、どの port でも一致する（RFC 8252 §7.3。`localhost` にも当てる） | ブリッジの文書がこれに頼っている |

## 同意画面

要求: [Worker の OAuth 認可](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/oauth-authorization.ja.md) R-7〜R-9

- **要求と GitHub の間に、Worker の画面を置く。** redirect URI は誰でも登録でき、文書にも書ける。GitHub App を認可済みの利用者は、GitHub が何も出さずに callback へ戻す。画面が無いと、`/oauth/authorize` の URL を開くだけで、登録された任意の redirect URI へ code が渡った。2026-11-29 に本番で再現した。
- **client 名は未確認と書く。** client が自分で選ぶ名前である。攻撃者の host を示した画面で承認すれば、code は渡る。守りはこの画面であって、名前ではない。
- **以前の承認を覚えない。** 認可のたびに求める。
- **鍵は `GITHUB_CLIENT_SECRET` から導く。** 新しい secret が要らない。
- **token に種類を入れる。** 同意用の token を、GitHub 用の `state` の代わりに使えない。
- **cookie は `Lax` にする。** GitHub は callback へ、別の site からの GET で戻す。`Strict` では cookie が付かない。別の site からの form の送信には `Lax` の cookie が付かないので、束縛で落ちる。
- **cookie の値を使い回す。** 同じブラウザーで並ぶ flow が、互いを壊さない。
- **`form-action` を付けない。** ブラウザーは送信後の redirect にも当てる。行き先は GitHub か client の redirect URI である。
- **authorize は `302` を返し続ける。** ブリッジの事前の確認が `302` を受理の印として読む。公開済みのブリッジも動き続ける。

## 組織のメンバーに限る

要求: [組織メンバーに限ったサインイン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.ja.md)

- **名前の一覧ではなく、メンバーかどうかで決める。** 2026-12-02 に人が決めた。前は、非公開の App を承認できる利用者がサインインできた。発行済みの grant にも、次の refresh から効かせる。
- **Worker の token で問う。** refresh のときには、保存した利用者の GitHub token が切れていることがある。Worker の token は新しく、非公開のメンバーシップも読める。
- **拒んでも refresh token を回さない。** メンバーに戻れば、同じ token で続けられる。

## ブリッジ

要求: [ブリッジの認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/bridge-oauth.ja.md)

- **ブラウザーを開く前に、1 回だけ試す。** ブラウザーの flow では、文書が拒まれたことを見られない。
- **token に、発行した `client_id` を残す。** 別のプロセスが共有の登録を置き換えると、refresh が合わなくなる。
- **ファイルは書き終えてから置き換える。** 複数のプロセスが同じファイルを読む。
