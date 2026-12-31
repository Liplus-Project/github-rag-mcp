# github-rag-mcp インストールガイド

言語: [English](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.md) | 日本語

## Prerequisites

- Cloudflare account
- 対象 repository に access できる GitHub account
- Node.js 18+
- npm
- Wrangler CLI

Wrangler が未導入なら:

```bash
npm install -g wrangler
```

## 1. Clone と dependency install

```bash
git clone https://github.com/Liplus-Project/github-rag-mcp.git
cd github-rag-mcp
npm install
```

## 2. Cloudflare に login

```bash
wrangler login
```

## 3. Cloudflare resource を作成

### 3.1 Vectorize index

```bash
wrangler vectorize create github-rag-issues --dimensions 1024 --metric cosine
```

### 3.2 Metadata index

structured filter を使う前に metadata index を作る。

```bash
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name repo
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name type
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name state
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name milestone
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
# label/assignee 展開フィールド (将来の Vectorize OR フィルター対応に備えて格納)
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_0
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_1
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_2
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name label_3
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name assignee_0
```

Vectorize の10 property上限をすべて使う。`assignee_1` は metadata に保存し、現行 post-filter でも使い続けるが、metadata index は意図的に持たない。`path_prefix` は ranking 前に dense 候補を絞る必要があるため、`doc_path` がその枠を使う。

### 3.3 KV namespace

```bash
wrangler kv namespace create OAUTH_KV
```

返された namespace ID を `wrangler.toml` に反映する。

### 3.4 D1 database（hybrid retrieval の FTS5 sparse 側）

BM25 / FTS5 sparse index 用の D1 database を作成する。

```bash
wrangler d1 create github-rag-fts
```

返された `database_id` を `wrangler.toml` に反映する:

```toml
[[d1_databases]]
binding = "DB_FTS"
database_name = "github-rag-fts"
database_id = "<ここに ID を貼る>"
migrations_dir = "migrations"
```

初回 migration を適用する（`search_docs` と 2 つの FTS5 virtual table を作成）:

```bash
wrangler d1 migrations apply github-rag-fts
```

新規 D1 database への初回デプロイ時は `--remote` も実行する:

```bash
wrangler d1 migrations apply github-rag-fts --remote
```

## 4. GitHub App を作成

OAuth と repository access 用の GitHub App を作成する。

推奨設定:

| Field | Value |
|---|---|
| Homepage URL | `https://<your-worker>.workers.dev` |
| Callback URL | `https://<your-worker>.workers.dev/oauth/callback` |
| Webhook URL | `https://<your-worker>.workers.dev/webhooks/github` |
| Webhook active | enabled |

推奨 repository permission:

- Issues: read
- Pull requests: read
- Checks: read
- Commit statuses: read
- Contents: read
- Metadata: read

下のサインイン判定に使う organization permission:

- Members: read

購読 event:

- Issues
- Pull requests
- Issue comment
- Pull request review
- Pull request review comment
- Push
- Release

追跡したい repository に App を install する。

## 5. Secret を設定

Cloudflare に次の secret を設定する。

- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `GITHUB_TOKEN`
- `GITHUB_WEBHOOK_SECRET`
- `ADMIN_TOKEN`（[管理 endpoint の合言葉](#管理-endpoint-の合言葉)を参照）

例:

```bash
echo "<client-id>" | wrangler secret put GITHUB_CLIENT_ID
echo "<client-secret>" | wrangler secret put GITHUB_CLIENT_SECRET
echo "<github-token>" | wrangler secret put GITHUB_TOKEN
echo "<webhook-secret>" | wrangler secret put GITHUB_WEBHOOK_SECRET
```

`GITHUB_TOKEN` は、下の GitHub App を設定するまで、Worker が GitHub を読む token である。

### 管理 endpoint の合言葉

管理 endpoint（`/admin/*`）はすべて、`ADMIN_TOKEN` ヘッダが Worker secret の `ADMIN_TOKEN` と完全一致するときだけ動く。secret が未設定・空の間は、すべて 401 を返す。`GITHUB_TOKEN` と Authorization bearer は受け入れない。値はこのためだけに作った乱数にし、GitHub の token を使わない。次の手順は人が行う。値を chat、issue、commit、設定ファイル、`[vars]` に置かない。

1. リポジトリのルートで乱数の値を作り、Worker secret に登録する。次のコマンドは値を表示せず、クリップボードに残す。

   ```powershell
   $bytes = New-Object byte[] 32
   [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   $adminToken = -join ($bytes | ForEach-Object { $_.ToString('x2') })
   $adminToken | npx wrangler secret put ADMIN_TOKEN
   Set-Clipboard $adminToken
   ```

   ```bash
   admin_token="$(openssl rand -hex 32)"
   printf %s "$admin_token" | npx wrangler secret put ADMIN_TOKEN
   printf %s "$admin_token" | pbcopy   # Windows: clip.exe / Linux: xclip -selection clipboard
   ```

   `wrangler secret put` は、次の節の手順 4 にある理由で拒否されることがある。

2. 同じ値を、endpoint を呼ぶ側の環境変数 `ADMIN_TOKEN` に入れる。Pullcept の席の環境変数のように、暗号化して保存される所を使う。動いているプロセスには新しい変数が見えないので、起動し直す。
3. クリップボードを消し、値を作った shell を閉じる。
4. 下の `dry_run=true` のような、何も変えない呼び出しで確かめる。ヘッダがあれば 200、無ければ 401 になる。

ヘッダは変数の名前で渡し、値がコマンドラインや履歴に残らないようにする。

```powershell
Invoke-RestMethod -Method Post -Headers @{ ADMIN_TOKEN = $env:ADMIN_TOKEN } `
  -Uri 'https://<your-worker>.workers.dev/admin/purge-repo?repo=owner/old-name&dry_run=true'
```

```bash
printf 'ADMIN_TOKEN: %s' "$ADMIN_TOKEN" | curl -X POST -H @- \
  'https://<your-worker>.workers.dev/admin/purge-repo?repo=owner/old-name&dry_run=true'
```

値を入れ替えるときは、同じ手順を繰り返す。新しい値を登録した時点で古い値は使えなくなるので、呼ぶ側は変数を直すまで 401 になる。漏れたおそれがあるときは、すぐに入れ替える。管理 endpoint をすべて閉じるには `npx wrangler secret delete ADMIN_TOKEN` を実行する。

### Worker の GitHub 読み取り用の GitHub App

個人の token は、その人がアクセスを失うと使えなくなる。組織として GitHub を読むには、組織が所有する GitHub App のインストールトークンを使う。次の手順は人が行う。秘密鍵を chat、issue、commit、`[vars]` に置かない。

1. 組織所有の App の設定画面で、4 章の読み取り権限があることと、組織に install 済みであることを確認する。
2. `wrangler.toml` の `[vars]` に `GITHUB_APP_ID` と `GITHUB_APP_INSTALLATION_ID` を設定して deploy する。どちらも秘密ではない。リポジトリには Liplus-Project の deployment の値（App `liplus-rag-mcp-org`）が入っているので、自分の deployment では置き換える。installation ID は、install の設定画面の URL の末尾の数字。
3. App の設定画面の **Private keys** で **Generate a private key** を押す。`.pem` ファイルがダウンロードされる。変換は要らない。
4. リポジトリのルートで、そのファイルを Worker secret に登録する。対話入力は 1 行しか受け取らないので、ファイルを渡す。

   ```bash
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/downloaded.private-key.pem
   ```

   ```powershell
   Get-Content -Raw path\to\downloaded.private-key.pem | npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   ```

   最新の Worker version が deploy されていない間は `wrangler secret put` が拒否される。未マージのブランチのビルドでも起きる。先に main を deploy してから、もう一度実行する。

5. ダウンロードしたファイルを削除する。
6. `npx wrangler tail` で次の cron を見る。`GitHub App installation token unavailable` と `401` が出ず、watermark が進むことを確認する。

登録した時点から、GitHub の読み取りはインストールトークンだけを使う。取得できないときは読み取りが失敗して理由がログに出る。`GITHUB_TOKEN` には切り替わらない。`GITHUB_TOKEN` に戻すには `npx wrangler secret delete GITHUB_APP_PRIVATE_KEY` を実行する。

install で選ばれていない公開リポジトリが読めない場合（ログに 404 か 403）は、install の対象リポジトリに追加する。

### サインインできる利用者

サインインできるのは、1 つの GitHub 組織の active なメンバーだけで、サインイン時と token の refresh のたびに確認する。組織は `wrangler.toml` の `[vars]` の `LOGIN_ORG` で、未設定なら `Liplus-Project`。自分の deployment では設定する。

確認には上の Worker の GitHub 読み取り token を使う。`GITHUB_APP_PRIVATE_KEY` が登録済みなら、組織所有の App に組織権限 **Members: read** が要る。App の設定画面の **Permissions** で **Organization permissions > Members** を **Read-only** にし、組織の install 側で更新された権限を承認する。鍵が未登録なら、`GITHUB_TOKEN` は組織メンバーのもので、組織メンバーシップを読めること（classic token は `read:org`、fine-grained token は Members: read）。

権限が整うまでは、すべてのサインインと refresh が拒否される。判定は fail closed である。

## 6. Variable を設定

`POLL_REPOS` に comma-separated list で repository を設定する。

例:

```toml
[vars]
POLL_REPOS = "owner/repo1,owner/repo2"
```

## 7. Worker を deploy

```bash
wrangler deploy
```

## 8. Deploy 後の確認

次を確認する。

- OAuth callback が通る
- webhook delivery が成功する
- Cloudflare log に cron run が出る
- MCP endpoint へ到達できる

推奨確認フロー:

1. Worker URL を開いて OAuth を完了する
2. 追跡対象 repository の issue を更新する
3. webhook delivery が Worker に届くことを確認する
4. search result に反映されることを確認する

## 9. 後から metadata filtering を有効化した場合の再 index

vector 作成後に metadata index を追加した場合、stored hash を reset して次回 cron で全件 re-embed させる。

既存 deployment はmetadata indexを変更する前に実在一覧を確認する。

```bash
wrangler vectorize list-metadata-index github-rag-issues
```

`doc_path` がすでに存在すれば変更不要。存在せず、一覧が10件未満なら何も削除せず追加する。

```bash
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
```

10枠すべて使用済みで、かつ `assignee_1` が一覧に実在する場合だけ、未使用の将来用 filter 枠を置き換える。

```bash
wrangler vectorize delete-metadata-index github-rag-issues --property-name assignee_1
wrangler vectorize create-metadata-index github-rag-issues --type string --property-name doc_path
```

10枠使用済みでも `assignee_1` が実在しない場合は、別の未使用な将来用 index を明示的に選ぶ。production pre-filterを推測で削除しない。

`doc_path` index 作成前に upsert 済みの vector は path filter の対象にならない。既存 doc に `path_prefix` を使う repository ごとに reset する。metadata index 作成後に追加する新しい固定コーパスには過去分の再 index は不要。

Admin endpoint:

```text
POST /admin/reset-hashes?repo=owner/repo
```

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

対象は repository の全種類（issue / PR、release、コメント、review、文書、Wiki、commit diff）で、すべて埋め込み直す。全文索引の行はその場で消え、後の cron が 1 run ごとの上限の中で戻していく。特に commit diff は 1 時間に最大 5 commit ずつ過去へ遡るので、履歴の長い repository では戻るまで何日もかかる。その間、ベクトル検索の側は元の行のまま使える。

### repository の名前が変わったとき

索引は repository 名を鍵にしているので、新しい名前では最初から取り込み直しになる。

1. `POLL_REPOS` を新しい名前に変えて deploy する。
2. 旧名の分を消す。戻せないので、先に `dry_run=true` で数を確かめる。応答の `done` が `true` になるまで繰り返す。

```text
POST /admin/purge-repo?repo=owner/old-name&dry_run=true
POST /admin/purge-repo?repo=owner/old-name
```

## 10. commit diff の欠損期間を再走査する（gap backfill）

ある期間の commit diff が欠けている場合（旧版 poller が取りこぼした、あるいは特定 commit が失敗し続けて watermark が止まっている場合）、diff poller の watermark を巻き戻す。次回 `:30` cron が `since` 以降を古い側から順に、取りこぼしなく再走査する。

Admin endpoint:

```text
POST /admin/diff-watermark?repo=owner/repo&since=2026-07-06T00:00:00Z
```

パラメータ:

- `repo` — `owner/repo` 形式。`POLL_REPOS` に含まれている必要がある
- `since` — 解釈可能な timestamp。次回 run の再開位置として watermark に格納される
- `phase` — `forward`（既定）は `diffs:{repo}` を巻き戻す。`backfill` は `diffs_backfill:{repo}` を移動する（履歴遡行が止まった時の解除用）

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

運用上の注意:

- 追いつき速度は 1 repo 1 run あたり 2 軸で決まる: commit 数 5 件と、`POLL_REPOS` の repo 数から導出される phase ごとの file 予算（6 repo なら各 18 file 前後）。毎時 `:30` なので、commit が小さい範囲では約 120 commits/日、file 数が多い commit では遅くなる——予算を超える commit は複数 run に分割され、最後の file が index されるまでその watermark は止まる。数週間分の欠損は数日かかる
- worker log の `{repo} diffs: ... [processed=.., partial=.., failed=.., deferred=..]` 行は 3 者を区別する: `partial` は分割途中の commit、`deferred` はその run が到達しなかった commit で、いずれもエラーではない
- 再走査中も新規 commit は影響を受けない（webhook 経路が即時 index する）
- upsert は `(repo, commit_sha, file_path)` で idempotent なので、index 済み期間を再走査しても安全
- 進捗は worker log の `{repo} diffs: forward [...]` 行、または該当期間を `type: "diff"` で検索して確認する

## 11. migration 0006 適用後に full-text index を再分かち書きする

migration `0006_fts5_segmented_nat_index.sql` は `content_fts` 列を追加し、生本文のコピーで初期化する。実際の分かち書きは JavaScript（`Intl.Segmenter`）にしか存在しないため、migration より前に索引された row はこの endpoint が走るまで未分割のまま残る。それまでの間、該当 row に対する日本語の句クエリは sparse 候補が 0 件のままになる。

migration 適用後に一度だけ実行する。deploy 以降に索引された row は取り込み経路が既に分かち書き済みで書いている。

順序は **migration 適用 → worker deploy → この backfill** とする。migration から deploy までの間、稼働中の旧版は `content_fts` を書かないため、その窓で索引された row は v3 index に空テキストとして入る。backfill が生の `content` から書き直すので、この窓は自己修復する。逆順は成立しない。migration 前に deploy した worker は upsert のたびに `no such column: content_fts` で落ちる。

Admin endpoint:

```text
POST /admin/backfill-fts-segments
```

パラメータ:

- `repo` — 任意の `owner/repo` filter。省略すると全 repository を走査する
- `cursor` — 再開位置の `rowid`（既定 `0`）。前回 response の `nextCursor` をそのまま渡す
- `limit` — 1 回あたりの row 数、`1..200`（既定 `50`）

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

Response:

```json
{ "repo": null, "cursor": 0, "limit": 50, "scanned": 50, "updated": 41, "nextCursor": 812, "done": false }
```

運用上の注意:

- `nextCursor` を渡し直しながら `done` が `true` になるまで繰り返し呼ぶ
- どの時点でも `cursor=0` から再実行してよい。分かち書きが既に一致する row は書き込まず skip するため、完了済みの backfill を再実行すると `updated: 0` になる
- 1 回の呼び出しで発行する D1 操作は最大 2 回なので、中断しても batch が中途半端に書き込まれた状態は残らない
- 確認は `fusion: "sparse_only"` で日本語の句クエリを投げ、`sparse_candidates` が 0 でないことを見る

## 12. cron を待たずに wiki を索引する

`:45` の wiki cron は 1 run あたりの page 数に上限があり、保存した cursor から再開する。したがって深い wiki が全体をカバーするまで ceil(pages / 20) 時間かかる。それでは遅い場合にこの endpoint を使う — repository を繋いだ直後、wiki を一括投入した直後、poller 修正後のカバレッジ復旧など。

Admin endpoint:

```text
POST /admin/backfill-wiki?repo=owner/repo
```

パラメータ:

- `repo` — `owner/repo`。`POLL_REPOS` に載っている必要がある
- `limit` — 1 回の呼び出しで許す raw content の fetch 試行数、`1..40`（既定 `20`）
- `cursor` — この slug の次から再開する。省略すると保存済み cursor の続きから。空（`cursor=`）を渡すと列挙の先頭からやり直す（周回の起点もそこに戻る）

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

レスポンス:

```json
{ "repo": "owner/repo", "pages": 77, "fetches": 20, "subrequests": 137, "visited": 20,
  "embedded": 18, "skipped": 2, "failed": 0, "inconclusive": 0, "removed": 3,
  "orphansDeferred": 5, "orphansWithheld": 0,
  "startCursor": "", "nextCursor": "current-architecture-as-concession",
  "lapAnchor": "", "wrapped": false, "enumerated": true, "exhausted": false,
  "done": false }
```

運用上の注意:

- `done` が `true` になるまで繰り返し呼ぶ。cron と cursor を共有するので、互いに前進させ合う（競合しない）
- `done`（= `wrapped`）は「cursor が列挙を一周した」という意味で、1 回の呼び出しで全 page を踏破したという意味ではない。`pages` が `limit` を超える wiki では 1 回で `true` にはならず、`ceil(pages / limit)` 回で成立する。77 page を既定 `limit=20` で回すなら 4 回（issue #188）
- `lapAnchor` は現在の周回の起点 slug（`""` は列挙の先頭）。周回は `lapAnchor` の次の page から始まり、`lapAnchor` に戻ってきた時点で閉じる。`nextCursor` と併せて見れば途中経過が分かる
- `enumerated: false` は `/wiki/_pages` の scrape が失敗したという意味。何も索引せず、意図的に何も削除していない。空の wiki と解釈せず再試行すること
- `orphansDeferred` は、その run で**到達しなかった**削除候補の数。削除枠と probe 枠のどちらかが尽きて打ち切った分にあたる。0 になるまで呼び続ける。到達した上で見送った候補は `orphansWithheld` の側に数えられる — 枠が分かれているので、見送りが削除枠を消費して後ろに並ぶ実削除を止めることはない（issue #197）
- `fetches` は、その call の**先頭** page が予算より多くの候補を必要とした場合に限り `limit` を最大 3 超える。1 page の probe は最大 4 回（ファイル名候補 2 × `md` / `markdown`）で、途中で打ち切った probe は結果を観測したことにならないため、そのままでは cursor を進めないまま毎回同じ page を probe し直すことになる。そこで各 call の先頭 page だけ候補リストを試し切らせている。2 page 目以降は予算どおりに打ち切る（issue #192）
- `failed` は、ファイル名 / 拡張子の候補が全て 404 を返したことを**観測できた** page の数。`inconclusive` は、probe が応答ではなく例外を投げたために不在を観測できなかった page の数（ネットワークエラー、または subrequest 枯渇）。両者は "all candidates 404" という同一の文言で報告されており、実在する page が「無い」と読めたのはそのためである（issue #248）。`inconclusive` が 0 でない場合、それは wiki についてではなく run についての信号であり、当該 page は次の周回で再試行される
- `subrequests` はその call が消費した量で、run 予算と同じ数え方（external と internal の合計。[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-2 と、[取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md)の「run 予算」を参照）。call ごとに独自の run 予算を持ち、収まらなくなった page の手前で cursor をその手前に置いて止まる。変更された page が多いと `limit` より少ない件数で終わることがあるので、続きは再度呼ぶ
- `exhausted: true` は、その call の途中で invocation の subrequest が尽きたことを示す。walk はそこで cursor を動かさずに停止し、reap も省略されるので、確認できていない事実に基づいて failed や削除が記録されることはない。続きは再度呼べば進む。cron 経路ではこれが run 全体を終了させ、残りの repo は未接触で先送りされる（issue #248）
- `orphansWithheld` は、削除候補に挙がったが content がまだ配信されていた（あるいは実在確認が結論を出せなかった）ため削除を見送った page 数。0 でない場合、`_pages` の scrape が**実際の wiki より少なく返っている**という意味。page 自体は無傷で守られており、調べるべきは列挙のほう。見送った page 名は worker のログに出る（issue #187）
- カバレッジの確認は `search_docs` の `type = 'wiki_doc'` 行と `https://github.com/{repo}/wiki/_pages` の page 一覧を突き合わせる

## 13. 移行前の doc ベクトルを掃除する（一回性）

vector id は 2026 年 4 月に平文形式（`{repo}#doc-{path}`）から hash 形式へ移行した。削除経路はいずれも**現行**の id を計算するため、移行前に書かれた doc ベクトルは二度と名指しできない。Vectorize に残り続け、移行前の内容のまま dense 検索に出て、同じファイルの現行行から候補枠を 1 つ奪う。ファイルを消しても解決しない — reap は現行世代の行だけを消し、旧世代を残す（issue #204）。

移行前から索引していた repository ごとに一度だけ実行する。旧形式で組み直した id だけを削除し、再 embed は伴わない。

Admin endpoint:

```text
POST /admin/purge-legacy-vectors?repo=owner/repo
```

パラメータ:

- `repo` — `owner/repo`
- `dry_run` — `true` で件数だけ返し、Vectorize を一切呼ばない
- `surface` — `doc`（既定）。受け付ける値はこれだけ。移行は全 surface の id を変えているが、孤児が実測できているのは doc だけ
- `limit` — 1 回の呼び出しで扱う id 数、`1..2000`（既定 `500`）
- `cursor` — 再開位置。前回のレスポンスの `nextCursor` をそのまま渡す

ボディ（任意）:

```json
{ "paths": [".claude/CLAUDE.md", ".claude/rules/model/absolute.md"] }
```

すでに repository から削除済みの path。旧 id は worker に残っている情報からは列挙できないので、明示的に名指す必要がある。`paths` 由来の候補はツリー由来より先に処理されるので、上限に当たる run でも先に到達する。

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

レスポンス:

```json
{ "repo": "owner/repo", "surface": "doc", "dryRun": false, "candidates": 512,
  "skippedOversize": 3, "treeTruncated": false, "cursor": 0, "limit": 500,
  "targeted": 500, "deleted": 500, "remaining": 12, "nextCursor": 500, "done": false }
```

運用上の注意:

- `done` が `true` になるまで `nextCursor` を渡して繰り返し呼ぶ。`remaining` が per-run 上限で残った件数。1 回の walk では毎回同じ `paths` ボディを送ること — cursor は `paths` を先頭に並べた順序リストへの添字なので、途中で外すと以降の位置が全部ずれる
- 何度実行しても安全。存在しない id の削除は no-op なので、完了済みの purge を再実行しても `candidates` は同じで何も変わらない。途中で失敗した場合は同じ `cursor` から再開する
- `skippedOversize` は Vectorize の 64 byte id 上限を超える旧 id の数。これらは upsert 時点で弾かれている（その溢れこそが移行の理由）ので、対応するベクトルは存在せず、送信もしない
- `treeTruncated: true` は Git Trees API が一覧を打ち切ったという意味で、候補のうちツリー由来の側が部分的になる。明示 `paths` の側は影響を受けない
- 現行世代のベクトルが巻き込まれることはない。2 つの id 形式は交わらず（`{repo}#doc-…` と `d:…`）、削除呼び出しに渡すのは組み直した旧 id だけ
- 残差は増えない — 旧形式が書き込まれた期間は移行時点で閉じている。したがってこの endpoint は repository ごとに一回性で、定期実行するものではない
- 確認は二重索引されていたファイルを検索し、移行前のコピー（古い内容・dense のみ）が出なくなることを見る

## 14. close 済みなのに `open` のまま残っている索引行を揃える

issue / PR が open の状態で索引された行は `state: "open"` を持つ。その後の state 変更を索引へ反映するのは metadata のみを更新する経路だが、この経路は自分が守っている mirror 書き込みより**先に**差分検出の基準を進めていた。そのため mirror が失敗しても二度と再試行されず、行は「まだ生きている項目」として検索に出続けた（issue #209）。順序は発生源側で修正済み。この endpoint は旧順序が残した行を修復する。

再 embed は伴わない。実際の state は repo ごとに 1 回の `state=open` 一覧から取り、sparse 側は `UPDATE`、dense 側は既存の vector 値をそのまま再 upsert して metadata の `state` だけ差し替える。`/admin/reset-hashes` はこの用途には使えない — repository 全体の再 embed を起こす。

Admin endpoint:

```text
POST /admin/backfill-issue-state?repo=owner/repo
```

パラメータ:

- `repo` — `owner/repo`
- `dry_run` — `true` で件数だけ返し、D1 にも Vectorize にも書かない
- `limit` — 1 回の呼び出しで見る行数、`1..1000`（既定 `200`）
- `cursor` — 再開位置の issue 番号。前回のレスポンスの `nextCursor` をそのまま渡す

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

レスポンス:

```json
{ "repo": "owner/repo", "dryRun": false, "openOnGitHub": 33, "cursor": 0, "limit": 200,
  "scanned": 165, "stale": 132, "ftsUpdated": 132, "vectorsUpdated": 130,
  "vectorsMissing": 2, "nextCursor": null, "done": true }
```

運用上の注意:

- `done` が `true` になるまで `nextCursor` を渡して繰り返し呼ぶ
- 何度実行しても安全。GitHub 側でまだ open な行は書き込みなしでスキップされるので、完了済みの修復を再実行すると `stale: 0` が返る
- 方向は一方向（`open` → `closed`）。欠陥が生んだ方向であり、検索を害する方向（閉じた判断が生きた検討事項として再供給される）でもある。走査対象が索引全体でなく open 集合の大きさに比例する点も、この方向に限る理由
- open 一覧が 50 ページを超える場合、何も閉じずにエラーで中断する。「一覧に無いこと」が close の根拠なので、部分的な一覧を使ってはならない
- `vectorsMissing` は対応する vector が無い stale 行の数。これは索引欠落側（issue #210）の面で本 endpoint の範囲外。sparse 側は存在するので、そちらは修復する
- dense 側の書き込みが失敗した場合、D1 に触れる前に呼び出し全体が失敗する。中途半端な修復を残さないための設計なので、同じ `cursor` で再実行する
- 確認は close 済みと分かっている項目を `state: "closed"` で検索するか、`SELECT COUNT(*) FROM search_docs WHERE repo = ? AND type IN ('issue','pull_request') AND state = 'open'` が実際の open 数と一致することを見る

## 15. 索引に一度も載らなかった issue / pull request を取り込む

poller は 1 run で最大 200 件を fetch する一方、embed するのは最大 50 件で、旧実装は batch 全体を追い越して watermark を進めていた。embedding 予算で見送った項目には retry の印が付くが、以後どの `since` window もそれを fetch しない。結果として、索引対象 repository の issue / pull request 履歴の約 55% が一度も索引に載っていなかった（issue #210）。watermark は発生源側で修正済みだが、それは漏れを止めるだけ — 取り残された項目が再 fetch されるのは `updated_at` が動いたときだけで、閉じた履歴はもう動かない。この endpoint が欠落そのものを走査する。

実行は watermark 修正の deploy の**後**。順序を逆にすると、backfill 済みの索引に、同じ穴から落ちた新しい項目が混ざる。

Admin endpoint:

```text
POST /admin/backfill-issue-index?repo=owner/repo
```

パラメータ:

- `repo` — `owner/repo`
- `dry_run` — `true` で走査範囲の欠落量だけを測り、GitHub からは何も取得しない
- `limit` — 1 回の呼び出しで試す候補番号の数、`1..20`（既定 `15`）。dry run では無視される
- `cursor` — 再開位置の issue 番号。前回のレスポンスの `nextCursor` をそのまま渡す

認証:

- `ADMIN_TOKEN` ヘッダに worker secret の `ADMIN_TOKEN` と同じ値を送る（5 章）

レスポンス:

```json
{ "repo": "owner/repo", "dryRun": false, "cursor": 0, "limit": 15, "maxNumber": 1690,
  "scannedTo": 603, "candidates": 15, "attempted": 15, "indexed": 14, "absent": 1,
  "failed": 0, "nextCursor": 603, "done": false }
```

運用上の注意:

- まず `dry_run=true` で規模を測る。embedding 予算を使わず、走査した範囲（1 回あたり最大 5000 番）の `candidates` を返す
- `done` が `true` になるまで `nextCursor` を渡して繰り返し呼ぶ。既定の `limit` なら 900 件欠けている repository で 60 回
- 上の 2 つの修復と違い、この endpoint は **embed する**。1 候補あたり、Workers Free の 1 invocation の external 50 のうち 2（GitHub の fetch と Workers AI の embed）を消費する（issue #216、issue #311）。既定値は実測に合わせてある — `15` は本番で `failed: 0` を実測した最大値、`25` は毎回最後の 1 件を落とし、`50` は `Too many subrequests by single Worker invocation` で呼び出し全体が失敗した。`20` を超える指定は拒否される
- `limit` は厳密でなくてよい。**取り込みそこねた最初の候補の 1 つ手前で cursor を止める**ので、次の呼び出しはその番号から再開する（追い越さない）。`limit` が大きすぎたときの代償は 1 回分の無駄な呼び出しであって、取りこぼしではない
- 何度実行しても安全。`search_docs` に行がある番号は fetch すらしないので、完了済みの sweep を再実行すると `candidates: 0` が返る。途中で失敗した呼び出しは同じ `cursor` から再開する
- `absent` は GitHub が 404 を返す番号の数（削除された issue、transfer で repository の外に出た番号）。これらは以後の sweep でも候補に残り続けるので、完了した repository でも `candidates` が小さな非ゼロを返すことがある。これらで cursor は止めない — 誰が何回試しても取り込めない番号なので、そこで止めると retry の境界にならず sweep が永久に停止する
- `failed` は embed が着地しなかった候補の数。cursor をその最初の 1 件の手前で止めているので、次の呼び出しがまずそれを再試行する
- したがって、毎回必ず失敗する候補があると sweep は止まる。止まったことは応答に現れる — `nextCursor` が渡した `cursor` と同じ値で返り、`failed` が 1 以上になる。手動で越えるには `cursor = nextCursor + 1` を渡す（詰まっている番号は `nextCursor + 1`、run log にも `held before #N` として出る）
- 取り込みは body-hash 判定を強制的に飛ばすので、vector はあるが FTS5 行が無い項目も修復される。次の poll を待つのでは代替できない理由がここ
- 確認は distinct な番号を数える: `SELECT COUNT(DISTINCT number) FROM search_docs WHERE repo = ? AND type IN ('issue','pull_request')` が実際の issue + PR 件数に近づく

## Versioning and published artifacts

公開 bridge の版は、リリース前の PR で `mcp-server/` に **commit した版**である。release tag（`v` に canonical SemVer を続けた形。例 `v0.13.0`。`+` の build metadata は付けない）はその版と一致しなければならない。公開のときに版を書き込む処理は無い。要件: [release-packaging](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.ja.md)。

版を上げるときは、リリース前の PR でリポジトリの root から実行する。

```sh
node scripts/sync-release-version.mjs v0.13.0
```

script は tag 全体と metadata 4 ファイルを検証してから書き込み、次の field だけを同期する。書き込み後に読み直し、全項目が tag の `v` を除いた版に一致することを assert する。

| 場所 | 更新する field |
|---|---|
| `mcp-server/package.json` | `version`。実行時 MCP serverInfo / remote clientInfo もこの版を使う |
| `mcp-server/package-lock.json` | `version` と `packages[""].version` |
| `mcp-server/manifest.json` | `version` |
| `mcp-server/server.json` | `version` と全 `registryType: "npm"` package entry の `version` |

依存版、schema 識別子、Node 条件、非 npm registry entry は保持する。private な root package の Worker 版は対象外。`--check` を付けると書き込まずに一致だけを検証する。CI の `package` job は pack の前に `mcp-server/package.json` の版で `--check` を走らせるので、どのコミットでも 4 ファイルの版がそろっている必要がある。

### CI が作るパッケージ

main への push と main へ向けた pull request のたびに、CI の `package` job が npm の tarball（`github-rag-mcp-<版>.tgz`）と MCP Bundle（`github-rag-mcp.mcpb`）を作り、artifact `github-rag-mcp-packages-<コミットの SHA>` として残す（main への push の run は 30 日、pull request の run は 7 日）。受入テストは候補コミットの main への push の run のこのファイルで行い、リリースは同じファイルを公開する。公開のときに作り直さない。

### リリースの公開

`.github/workflows/cd.yml` は手で始める（workflow_dispatch）。入力は tag、受入の結果のコメント、任意の概要。候補コミットと二つの SHA-256 はコメントから読み（形は [release-packaging R-6](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.ja.md)）、CI の artifact と照らしたあとで初めて、そのコミットに下書きのリリースを作り、二つのファイルを付け、確かめた tarball を npm に公開し、リリースを公開する。合わなければ何も公開せず、下書きを消す。npm に同じ版が同じ中身で既にあるとき（npm の段のあとで失敗した run の再実行）は npm への公開を飛ばし、違う中身なら失敗する。

<a id="npm-publishing-authentication"></a>
### npm 公開認証

`.github/workflows/cd.yml` は `github-rag-mcp` を `https://registry.npmjs.org` へ [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) で公開する。一つだけの `release` job が `contents: write`、`actions: read`、`issues: read`、`id-token: write` を持つ。この job は GitHub-hosted `ubuntu-latest` / Node 24 上で npm **11.19.1** を一時 runner に導入する（OIDC の最低条件は npm 11.5.1 / Node 22.14.0）。公開処理に `NODE_AUTH_TOKEN` / `NPM_TOKEN` を渡さない。公開に使う dist-tag と、公開を断る tag は [release-packaging R-4](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.ja.md) を参照。

npm package の trusted publisher は GitHub Actions / organization `Liplus-Project` / repository `github-rag-mcp` / workflow filename `cd.yml`、environment 名なし、直接の `npm publish` 許可に一致させる。公開するワークフローの名前は `cd.yml` のまま変えない。package の repository URL は `git+https://github.com/Liplus-Project/github-rag-mcp.git`。所有者は 2026-10-30 JST に登録済みと報告したが、registry 側との一致は許可された実公開が成功するまで未検証である。

workflow 検証、package dry-run、通常 CI は OIDC 認証を検証せず、package も公開しない。#256 は別途許可された release で OIDC 公開と配布物を確認するまで open で残す。その成功後、他用途がないことを確認して初めて旧 repository secret の削除を検討する。この実装では secret を取得・差替え・削除しない。

## Troubleshooting

### `GITHUB_TOKEN not configured`

GitHub を読むための worker secret（`GITHUB_APP_PRIVATE_KEY`、`GITHUB_TOKEN`）がどちらも未設定である。

### `GitHub App installation token unavailable`

`GITHUB_APP_PRIVATE_KEY` は登録済みだが、token を取得できなかった。行の残りが理由を示す。鍵が読めない、`GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID` がない、または GitHub の応答（401: 鍵がその App のものではないか削除済み、404: installation ID が違う、403: install が停止中）。

### `POLL_REPOS not configured`

plain-text variable が未設定である。

### GitHub API 401 / 403

使用中の token が失効しているか、権限または対象リポジトリが足りない。`GITHUB_APP_PRIVATE_KEY` が登録済みなら App の install を、未登録なら `GITHUB_TOKEN` を確認する。

### 組織メンバーシップでサインインや refresh が拒否される

`LOGIN_ORG` の active なメンバーでない利用者には、client に `access_denied`（サインイン）か `invalid_grant`（refresh）が返る。招待中もメンバーではない扱い。`temporarily_unavailable`（サインイン）か `503 server_error`（refresh）はメンバーシップを確認できなかったことを示し、原因は `npx wrangler tail` に出る。`Organization membership check answered 403` なら、多くは App に Members: read がないか、install 側で未承認である。

### OAuth callback fails

GitHub App の callback URL が worker 側 URL と完全一致していない。

### Webhook verification fails

`GITHUB_WEBHOOK_SECRET` が GitHub App 側設定と一致していない。


## Doc/wiki 全文 sparse 準備

取り込みの上限（8000 文字）より後ろを、`doc_context: matched` の検索で引けるようにする準備である。しなくても既定の取り込みと検索は動く。準備しても、埋め込みと既定の検索の応答は変わらない。何を満たすかは [文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) にある。

### 始める前に

1. 戻り先を控える。`wrangler d1 time-travel info github-rag-fts` の bookmark と、対象の repository・種類・件数を手元に残す。migration の前と、`apply=true` の前の両方で取り直す。
2. migration 0009 を適用する。準備の endpoint と有効化の両方に要る。既存の先頭の本文・FTS5 の表・vector は変わらない。

   ```bash
   wrangler d1 migrations apply github-rag-fts --remote
   ```

3. 準備の間は `DOC_SPARSE_CONTEXT_ENABLED = "false"` のままにする。`false` でも、準備の済んだ資料は `matched` で引ける。

2 つの endpoint には、Worker secret の `ADMIN_TOKEN` と同じ値を `ADMIN_TOKEN` ヘッダで送る（5 章）。文書の原文の取得には Worker の GitHub 読み取り token（5 章）を使う。secret の値を設定ファイル・repository・chat に置かない。

### 準備する

```text
POST /admin/backfill-doc-sparse?repo=owner/repo&type=doc
```

- `type` — `doc` か `wiki_doc`。別々に進める
- `apply` — `true` のときだけ書く。省略すると計画で、原文を取って確かめるだけで保存しない
- `limit` — 1 回の資料の数、`1..10`（既定 `5`）
- `max_bytes` — 1 回に読む原文の合計、既定・最大とも 1 MiB
- `cursor` — 再開位置（既定 `0`）。前回の応答の `next_cursor` を渡す
- `force` — `true` なら、同じ版で準備済みの資料も判定し直す

1. 計画を読み、対象・競合・エラーを確かめる。
2. bookmark と、restore したときに影響を受ける範囲を確かめてから、同じ引数に `apply=true` を足す。
3. 結果を見てから次の `cursor` へ進む。全 repository を一度に流さない。`next_cursor` が `null` なら終わりである。

同じ資料への適用を繰り返しても、全文・索引・vector は増えない。

応答は、対象の `repo`・`type`、`observed_at`、`source_bytes`（読み終えた原文の合計）、`budget_exhausted`（読めなかった分で上限に達した場合も `true`）、`counts`、資料ごとの `results`（版・状態・理由・大きさ）、`next_cursor` を持つ。

| `status` | 意味 | することと `next_cursor` |
|---|---|---|
| `success` | 全文を準備した（計画では、できる） | 進む。`prefix_version_repair: true` は、索引の行に残った古い版も直す印 |
| `unchanged` | 同じ版で準備済み | 進む |
| `out_of_range` | 上限を超えたか、UTF-8 として不正（`invalid_utf8`）で、先頭だけの扱い | 進む。次の版か `force=true` で判定し直す |
| `missing` | 記録か GitHub の原文が無い | 進む。直した後、`cursor` を手前に戻して呼び直す |
| `conflict` | 版か先頭が一致しない、または確かめられない | 同上。`source_byte_limit_unverified` は、始めの予算でも原文が収まらず、その回の残りの取得を止めた印 |
| `retryable_error` | 取得か書き込みの失敗。`byte_budget_deferred` は残りの予算が足りなかっただけ | その資料の手前に留まる。同じ `cursor` で呼び直す |

準備の状況は次で数える。

```text
POST /admin/doc-sparse-stats?repo=owner/repo&type=doc
```

`rows` は状態（`full` / `out_of_range` / `unprepared` / `version_mismatch`）と索引の版ごとの件数と合計の大きさである。`legacy_version_unverified` は、準備済みの行（`out_of_range` を含む）はあるが、索引の行に版の記録が無い件数。数えるのは索引済みの資料で、repository の今のファイルの数ではない。

### 取り込みでも全文を保つ

0009 の適用の後で `DOC_SPARSE_CONTEXT_ENABLED = "true"` にして deploy すると、文書と Wiki の取り込みが全文も書く。`false` の間に更新された資料は全文が無効になり、先頭だけの扱いに戻る。

### 元に戻す

普段の戻し方は、`DOC_SPARSE_CONTEXT_ENABLED` を `"false"` に戻して全文の書き込みを止めることである。既定の検索と先頭の取り込みは続く。

D1 全体の restore は、これとは別の判断である。

- 全文だけでなく、同じ D1 にあるほかの索引と関係エッジもその時点へ戻り、実行中の query と transaction は取り消される（[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)）。控えた bookmark と影響の範囲を確かめてから行う。
- 実行の間は、webhook・cron・管理 endpoint からの D1 への書き込みを止める。
- Durable Object と Vectorize は一緒に戻らない。restore の後で、構造化ストアの版・vector・先頭の行がそろっているかを別に確かめる。
- D1 の export は仮想表を扱えないので、この database のバックアップにはならない（[D1 import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)）。データの入った今の D1 への import だけを復元の保証にしない。空の D1 へ import して binding を切り替える方法は、完全なバックアップがあり、手順を検証できた場合に限る。
- この手順での restore は、まだ実行も検証もしていない（[経緯](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/records/ingestion-decisions.ja.md)「文書の全文」）。
