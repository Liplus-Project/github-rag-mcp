# github-rag-mcp 要求仕様

言語: [English](0-requirements.md) | 日本語

## Overview

`github-rag-mcp` は GitHub 上の project state を AI agent が検索・取得できるようにする MCP サーバーです。

対象にする artifact:

- issue
- pull request
- release
- repository documentation
- commit diff（削除済みファイルを含む判断履歴）

このシステムの目標は transcript memory ではなく recoverable project state です。

本プロジェクトは GitHub を shared working memory として扱います。

- issue は要件、未解決事項、タスク状態を保持する
- pull request は実装、review、CI 状態を保持する
- docs は固定化された理解を保持する
- release は出荷済みの節目を保持する
- commit diff は「その時点でどう判断して何を変えたか」の履歴を保持する（削除済みファイル・非 .md 拡張子を含む）

agent が行動するときは、必要な状態の断面を search で引き戻します。

カウンターパート:

- [github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp) は push ベースの awareness を担う
- `github-rag-mcp` は durable state 上の retrieval を担う

## Principles

### State over complete memory

会話や思考過程を丸ごと保存することは目指さない。

次の正しい行動に必要な state を保存し、取り戻せるようにすることを目指す。

### No unnecessary additions

memory layer は GitHub artifact の意味を変えるような推測や装飾を足さない。

### No loss of required information

memory layer は別 agent や別 session が安全に続きを行うために必要な制約、判断、現在地を落とさない。

### Human-visible memory

source of truth は引き続き人間が読める GitHub artifact にある。retrieval はその上に載る index であり、置き換えではない。

## Architecture

```text
GitHub webhooks + GitHub API
            |
            v
     Cloudflare Worker
     + MCP surface
     + webhook receiver
     + cron poller
     + embedding pipeline
     + hybrid retrieval (dense + sparse + RRF fusion + cross-encoder rerank)
            |
            +--> Vectorize             (dense: BGE-M3 1024d, cosine)
            +--> D1 FTS5               (sparse: BM25, porter + trigram)
            +--> Durable Object/SQLite (structured state, watermarks)
            +--> Workers AI BGE-M3     (embedding generation)
            +--> Workers AI bge-reranker-base (cross-encoder rerank)
```

## Components

### 1. MCP Surface

worker は HTTP 上で MCP tools を公開する。

Responsibilities:

- 認証済み MCP request を受ける
- semantic retrieval と structured retrieval の tool を公開する
- downstream agent がそのまま使える形式で state を返す

Worker の Zod contract を source of truth とし、bridge は生成した静的 JSON で `tools/list` を返す。起動時の auth/network は不要。`scripts/generate-tool-contracts.mjs` で再生成し、`scripts/check-schema-drift.mjs` は全4 tool の実 protocol と nested input/output schema、bounds、defaults、annotations の一致を CI で検査する。名前/enum のみだった旧 guard を拡張する（#259）。

#### プロトコル版 2026-07-28、単レーン

Worker が提供する MCP プロトコル版は **2026-07-28 のみ**。2025 系の互換レーンは
持たない。この版が要求するリクエスト毎の `_meta` envelope を欠くリクエスト
（2025 系の `initialize` ハンドシェイクを含む）は、endpoint が提供する唯一の版を
名指しした unsupported-protocol-version エラーで返る。SDK は旧版向けの
ステートレスなフォールバックを用意しているが、意図して有効化していない（gh#224）。

理由はフォールバックが技術的に誤りだからではなく、保守されないフォールバックが
死にコード化するからである。畳む条件は観測可能（旧レーンへの到達がゼロになる）だが、
観測しに行く者がいない。破断はコードではなく別チャネル、すなわち minor リリースと
README 注意書きで吸収する。

ステートレス化の帰結:

- セッションが無い。各リクエストはそのリクエスト専用に組み立てたサーバー
  インスタンスが処理する。セッション ID から解決するものは無く、`mcp-session-id`
  も発行しない。
- ユーザー同一性は、処理中のリクエストが持つ OAuth props から取る。インスタンスの
  フィールドではなく、ハンドラのリクエスト毎 auth context 経由で読む。
- かつて MCP を提供していた Durable Object（`RagMcpAgent` / `RagMcpAgentV2`）は
  経路から外れた。バインディング（`MCP_OBJECT`）とクラスは撤去し、`v3` の
  `deleted_classes` migration（#230）でクラスを削除した。保存済みインスタンスも
  併せて削除される。Worker が export する Durable Object クラスは実データを保持する
  `IssueStore` だけであり、#259 では独立 memory table を追加する。

この版は本 repository の 2 成果物のあいだの私的な契約である。Worker へ到達する経路は
npx ブリッジ（`mcp-server/`）だけ——`server.json` は stdio トランスポートしか宣言
していない——ため、第三者クライアントが版を交渉することはなく、ブリッジ側は探索せず
版を pin する。ブリッジが Claude Desktop に向ける面は SDK v1 / 2025 系のまま。
そちらの移行は別 issue（gh#228）。

Worker は全員共有の 1 デプロイ、ブリッジは利用者ごとであるため、切替は非対称になる。
Worker は一斉に飛び、ブリッジはホストプロセスの再起動でようやく追随する。版を固定して
いる利用者は再起動しても復旧しない。この層の切り捨ては明示的に受け入れる。

### 2. Webhook Receiver

webhook receiver は GitHub event を near real time で取り込む。

対象 event family:

- `issues`
- `pull_request`
- `release`
- `push`

Responsibilities:

- `GITHUB_WEBHOOK_SECRET` で署名検証する
- GitHub source IP を検証する
- event を embedding pipeline に渡す
- semantic store と structured store の両方を更新する

`push` はリポジトリ内の全 `.md` ファイルの変更検出に使う。同じ `push` event から per-commit diff も index する（1 commit × N files → N vector、各 vector は commit message + file path + patch を embedding input にする）。これにより削除済みファイルや非 `.md` 拡張子の判断履歴も semantic 検索可能になる。

**`push` 経路の doc 削除**は cron reap と同じ 3 面を teardown する — Vectorize / D1 FTS5 / structured store — それぞれ独立に実行するので、1 面の失敗が他を取り残すことはない（issue #206）。store record は最後に、他の 2 面が落ちたときだけ消す。record が残っていれば doc は cron reap の候補に残るので、部分失敗は次の cron run が片付け、残った行が取り残されることはない（issue #282）。graph edge を teardown しないのも cron reap と同じ理由で、doc vector ID が `doc_edges` の端点になりえないため（端点はすべて wiki か issue / PR の vector ID）。cron reap と違い per-run の削除枠は持たない。push payload が自分の削除件数を持っており、蓄積した backlog ではなく event で上限が決まるからである。レスポンスの `deleted` は 3 面すべてが落ちた doc を数えるので、`removed - deleted` が部分失敗の件数として delivery log から読める。cron reap 側の counter は代わりに**試行数**を数えるが、あちらではその counter が ETag hold を制御する budget counter を兼ねているためである。

### 3. Cron Poller

cron poller は fallback path である。

Responsibilities:

- webhook 取りこぼしを補償する
- 新しい repository の backfill を行う
- issue、pull request、release、docs、GitHub Wiki page、issue/PR comments、commit diff の変更を再取得する
- 一時障害後も store を収束させる

現在の deployment では hourly で 4 つの cron trigger に分けて実行する。重い surface は単独単位で 15 分ずつずらして発火させる:

- **`0 * * * *` (light)** — issues / pull requests / releases / docs
- **`15 * * * *` (comments)** — issue/PR comments のみ
- **`30 * * * *` (diffs)** — commit diffs のみ
- **`45 * * * *` (wiki)** — GitHub Wiki page のみ

各 invocation は独立した subrequest 予算を持つ。dispatch は `controller.cron` で `handleScheduled` 内で行う。未知の cron 表現は no-op log で silent regression を防止する。

**run 予算.** 1 invocation は予算を 1 つ（`RunBudget`、`src/run-budget.ts`）持ち、歩く全 repository・全 surface で共有する。上限の値はこのファイルの定数（`INVOCATION_LIMITS`）だけにあり、Workers Free に合わせてある。プランを変えたときはここを変える（issue #311）。

| 種別 | Free の上限 | 数えるもの |
|---|---|---|
| external | 50 | 外向きの `fetch` すべて（GitHub API、`github.com`、`raw.githubusercontent.com`、App トークンの取得）、リダイレクト 1 回ごと、Workers AI の呼び出し |
| internal | 1,000 | Durable Object の request、Vectorize の呼び出し、D1 の query |
| d1 | 50 | D1 の query。`batch()` は 1 と数える。internal にも数える |

external と internal の上限は Cloudflare の文書の値（[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)）で、D1 も文書の値（[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)）である。Workers AI・Vectorize・Durable Object がどちらに入るかは文書に書かれていない。本番の記録では決まる: 上限に当たったと観測された 8 run（2026-08-15T03:45Z と、2026-11-30 の 7 run）のすべてで、拒否されたのは「外向き request + Workers AI 呼び出し」のちょうど 51 個目であり、その後も Durable Object・Vectorize・D1 の呼び出しは成功し続けていた。D1 の 50 は守られている形跡が無い（62 query を拒否なしに終えた run がある）が、それでも従う。拒否された FTS5 書き込みは、issue / release / comment / diff の面ではログに出るだけで再試行されないからである。

- **上限の手前で止まる.** 仕事の単位（issue、release、doc、comment、commit、wiki page、削除の各 1 件）は、最悪の費用が残り（小さな予備 `INVOCATION_RESERVE` を除く）に収まるときだけ始める。実際の消費は呼び出しの場所で数える — request は `budget.fetch`、それ以外は binding の包みで数える。それでもプラットフォームに拒否されたら、その run ではそれ以上何も始めない。
- **先送りで漏れを作らない.** 予算が先送りした仕事は状態を進めない。issue の watermark は先送りした最初の項目の手前に固定し、releases と docs は ETag を据え置き、diff の watermark は取り込みきっていない最初の commit の手前に留まり、wiki の cursor は読んでいない最初の page の手前に留まる。予算に入らない repository は呼び出し自体を行わない。
- **順序は交代する.** どの cron も `POLL_REPOS` を、1 時間ごとに開始位置を 1 つずらして歩く（`rotateReposForRun`）。N repo なら各 repo は N 時間に 1 度先頭に立ち、いつも後ろになる repo は無い。offset は cron の `scheduledTime` から導くので、何も保存しない。
- **comment 面は進み具合を保存しない.** 毎 run、その repository で更新が新しい親から読み直す。予算で切れた分はその repository の次の番で読み、repo 単位の fetch 上限が届かない親は webhook 経路に委ねる。

以下の repo 単位の上限はこの予算とは別で、1 つの repository が run を使い切らないためのものである。

**ETag の据え置き.** 条件付き request を出す surface は 3 つある — issue / PR（issues list への `If-None-Match`）、releases（releases list）、docs（repository tree）— そしてこの 3 面は 1 つの規則に従う: **やり残しがある run は、受け取った ETag を保存しない。** やり残しとは retrieval surface に載らなかった項目のことで、理由は問わない — per-run cap が見送った場合も、embed が失敗した場合も同じ。どちらでも項目には retry の印が付き（空の `bodyHash`、または store 側で進んでいない `blobSha`）、次 run がその項目を見に来ることが前提になる。ところが ETag を保存すると、次 run の条件付き request は 304 を返して項目を見る前に return してしまい、印の付いた項目は同じ surface の**無関係な**項目が変更されるまで待たされる。`lastPolledAt` は進めるので、据え置いた run 自体は観測できる。

条件を 3 面それぞれに持たせず 1 つに揃えているのは、面ごとの条件が離れていくからである。releases 面は upsert cap だけを、docs 面は 2 本の cap だけを見ていたため、どちらも embed 失敗では ETag を更新してしまい retry が止まっていた（issue #211）。この一般形に最初に到達したのは issue / PR 面（issue #215）。*据え置き*の実装は releases / docs 面が「直前に保存した ETag を保持」、issue / PR 面が「何も保存しない」だが、この 2 つは等価である。保存済み ETag を送って 200 が返った run は、その surface が既にその ETag と異なることを証明しているので、次の request はどちらの形でも 200 になる。

残りの取り込み surface がこの規則の外にあるのは、書き漏らしではなく構造上の理由である。comment poller は条件付き request を出さない（親を、watermark の `etag` 列に置いたカーソルから順に歩く）。wiki poller の `etag` watermark 列が持っているのは HTTP ETag ではなく walk の cursor である。

issue / PR poller は `(lastPolledAt, now]` を `updated_at` 昇順で取得する。1 run あたり最大 `MAX_PAGES_PER_RUN` × 100 = 200 件を fetch し、そのうち embed するのは最大 `MAX_EMBEDDINGS_PER_RUN` = 50 件。この surface は commit diff と同じ watermark 不変条件に従う: **その run が retrieval surface に載せられなかった最も古い項目を watermark が追い越さない** — embedding 予算か run 予算で見送った項目と、embed に失敗した項目のどちらも対象。2 つの境界は別物として扱う。fetch がどこまで届いたか（poll 開始時刻、pagination が打ち切られた場合は最後に fetch した項目の `updated_at`）は上限にすぎず、取り込み境界がその下に watermark を留める。留める位置は境界の 1 秒手前で、GitHub の `since` filter が境界の項目自身を再び含むようにするため。

この pin が無い間、この surface は「fetch 件数 − embed 件数」の速度で取りこぼしていた。旧実装の watermark はどちらの分岐でも見送った項目より**新しい**位置に着地する — batch は昇順なので、予算はいつもその新しい端で尽きる — 一方で見送った項目に付く空の `bodyHash` は retry の印であって、以後どの `since` window もその項目を fetch しない。2026-08-03 の実測で、索引対象 repository の issue / pull request 履歴の約 55% が索引に載っていなかった。欠落が連続した番号帯ではなく散発に見えるのは、脱落が番号順ではなく `updated_at` 順に起きるため（issue #210）。**ETag も同じ条件で書き戻さない**（上記「ETag の据え置き」に従う）。

releases poller は releases list 全体を 1 回の条件付き request で読み、1 repo 1 run あたり最大 `MAX_RELEASE_UPSERTS_PER_REPO_PER_RUN` = 10 件を upsert する。list は有界で毎回全件読み直すため、この面は watermark を持たない。したがって ETag の据え置きがこの面唯一のやり残し機構である。cap が見送った release も、embed に失敗した release も、どちらも空の `bodyHash` で保存され、次 run で拾えるのは ETag を据え置いたからにすぎない（issue #149 / #211）。run 予算が先送りした release は書き込まずに残し、これも ETag を据え置く。

commit diff poller は 2-phase 構成:

- **forward phase** — `(lastPolledAt, pollStartTime]` の window を列挙し、その中の**古い側から**取り込む（webhook 取りこぼし時の redundancy）。watermark namespace は `diffs:${repo}`。
- **backward phase** — `until=oldestUnprocessedDate` で履歴を徐々に遡行する（新規 deployment や webhook 起動前の commit を backfill する経路）。watermark namespace は `diffs_backfill:${repo}`。

1 repo 1 run あたりの上限は、各 phase が 2 軸で持つ: commit 数 5 件と、file 数 `diffFileBudgetPerPhase`。`processAndUpsertCommitDiff` の upsert は `(repo, commit_sha, file_path)` で idempotent なので、webhook / 両 phase 間で overlap しても副作用はない。

commit 数は phase の消費量を縛れない。1 file の index は worst case で 3 subrequest（D1 FTS mirror 書き込み、store row、および embed batch の按分——1 batch は 2 subrequest を使い、`MAX_EMBEDDING_INPUT_CHARS` が 1 input を 8000 文字＝最大 24000 UTF-8 バイトに切り、endpoint は batch を「input 件数 × 最長 input」で課金するので 2 × 24003 = 48006 が天井 60000 に収まり、1 batch は最低 2 file を載せる）であり、1 commit は最大 300 file を運ぶため、5 commits のコストは 2 桁の幅を持つ。実測された帰結: `POLL_REPOS` の末尾 repo にある 44 file の commit で、embed batch 3 本すべてが `Too many subrequests by single Worker invocation` で拒否された。同じ loop の手前にある repo は正常に index されていた。そして後述の不変条件がその commit で watermark を止める——token 軸が起こしたのとまったく同じ、毎 cron 決定論的に再現する停止が、file 軸で起きた（issue #238）。

`diffFileBudgetPerPhase` は 1 phase の file 数を抑え、1 つの phase が run を使い切らないようにする。internal の上限の 90% を `repoCount × 2` で割り、1 file 3 subrequest として file 数に換算し、5 を下限とする。`POLL_REPOS` は通常の config commit で増えるので（issue #233）、repo list から導出する。この上限の中で、run 予算が commit ごとにさらに縛る — file 数は残りの D1 query 数、embed batch 数は残りの external 数（`maxBatches`）で抑える。

file 予算は 1 commit を複数 run に分割しうる。間引きはしない: 1 run は残っている file の先頭側を index し、次の run は structured store（`GET /diffs`）から index 済み path を読み戻してそこから続ける。この読み戻しが分割を収束させる——これが無いと、上限付きの run が毎 cron 同じ先頭側を再 index し、その commit は永遠に完了しない。読み戻しを行うのは file 数が run に残る file 数か batch 数を超える commit だけなので、通常の commit はその判定に subrequest を払わない。またこの読み戻しが store 側エラーで失敗した場合は「まだ何も index されていない」と読むのではなく commit の失敗として扱う。前者は分割を黙って先頭からやり直させてしまう。

両 phase は同一の watermark 不変条件に従う: **取り込みに成功していない commit を watermark が追い越さない。** commit が「取り込み済み」とみなされるのは、detail 取得が成功し、かつ `processAndUpsertCommitDiff` の failed が 0 で、**さらに未処理の file が残っていない**場合のみ（embedding / Vectorize の失敗は throw ではなく戻り値で報告されるため、戻り値も判定に含める）。判定は dense 側のみを見る: D1 FTS mirror / store row の失敗は pipeline 側で log のみ・failed に計上しない設計で、vector は既に landing 済み・sparse index は reindex で reconcile されるため。mirror 側まで watermark の条件にすると、FTS 側の障害が diff surface 全体を止めてしまう。帰結:

- 失敗した commit、file 予算で一部しか index されなかった commit、そして 2 つの 1 run 上限のいずれかで持ち越された commit は、いずれも次回 run の window に残る。一部だけ index された commit はエラーではなく分割の途中であり、watermark を止めることが残りの file への到達性を保つ
- commit list 取得が失敗した run は watermark を動かさないので、その期間全体が再試行対象のまま残る
- forward phase は window の古い端を確定してからでないと watermark を進められないため、window は 100 件/page で列挙する。page が満杯なら「列挙不能」とみなして window 終端を半分に縮める（最大 8 回）。それでも収まらない場合は watermark を保持して log に出す — silent な欠損より、観測できる stall を選ぶ。

トレードオフは liveness で、毎回失敗し続ける commit はその phase の watermark を止める。run log に境界 commit の SHA が出るほか、`POST /admin/diff-watermark`（installation guide 参照）で watermark を手動で移動できる。旧版 poller が取りこぼした期間を再走査させる経路も同じ endpoint。

docs poller は `If-None-Match` 付きの条件付きリクエストで repository tree を読み、保存済みの doc record と差分を取る。blob SHA が動いた entry は re-embed し、store にあって tree に無い entry は削除する。**削除は 3 面を teardown する** — Vectorize / D1 FTS5 / structured store — それぞれ独立に実行するので、Vectorize の失敗が実際に retrieval される D1 行を取り残すことはない。store record は最後に、他の面がすべて落ちたときだけ消す。reap は候補を store から読むので、他の面に行が残ったまま record を消すとその行は二度と回収されず、削除済みの doc が検索に出続けていた（issue #282）。wiki の reap も同じ規則に従う。書き込み側も同様で、FTS5 の upsert が失敗したら doc / wiki の upsert 全体を失敗にする。store は古い版を保持し、次の poll がその page をやり直す。wiki 側の 4 面に対してここが 3 面なのは、doc vector ID が `doc_edges` の端点になりえないため。writer は 2 つで、`indexWikiEdges` は src 側も算出される dst 側も wiki vector ID、`indexIssueEdges`（issue #305）は src 側も dst 側も issue / PR の vector ID になる。この不変条件が変わったら、ここに edge の teardown を足すこと（issue #203）。なお削除が届くのは現行の vector ID 世代だけで、移行前世代は構造上到達できず、別経路で掃除する（Vector Store の「移行前世代」を参照）。

**削除の枠.** 削除は 1 repo 1 run あたり `MAX_DOC_DELETIONS_PER_REPO_PER_RUN`（既定 5）で cap する。wiki の削除と同じ guard で、1 つの PR が `.md` を 66 件削除すれば、その全件が 1 run に集中する。削除済み doc の store 行は消えるので残りの集合は縮む一方であり、drain は単調。したがってこの surface にはやり残しの経路が 4 本あり、**どれが効いても tree ETag は据え置く**（上記「ETag の据え置き」に従う）: fetch 枠か run 予算は未処理の変更 doc を残し（issue #149 / #311）、削除枠か run 予算は未削除の doc を残し（issue #203 / #311）、embed 失敗は store 行が古い `blobSha` を保持したままの doc を残し（issue #211）、削除の部分失敗は store record を残した削除済み doc を残す（issue #282）。

docs / releases のどちらの loop も、自前の embedding cap を持たない。両者の fan-out cap（各 10）が `MAX_EMBEDDINGS_PER_RUN` = 50 より小さく、embed 件数を構造的に抑えているため、かつて置かれていた guard は到達不能だった。到達不能な分岐は「それも ETag の据え置きを負うべきか」を読み手が判断できない状態を残し、issue #211 の穴が欠陥ではなく曖昧さとして読めてしまう原因になっていた。**この定数関係はテストで検証している**——各 cap の位置のコメントに委ねてはいない。この repo の fan-out cap は実際に調整される（issue #134 は comment fetch cap を 30 から 10 に下げた）ので、50 より上に引き上げた時に、その面の embed 上限が黙って消えてしまうからである。assertion が落ちることは「新しい cap が誤り」という判定ではない。その loop に embedding guard を戻し、見送った項目が ETag を据え置けるよう、その loop の ETag 据え置き条件に組み込む必要がある、という意味である。

wiki poller は `:45` cron 専属で、GitHub Wiki content の唯一の取り込み経路。Wiki は別 git repo (`{repo}.wiki.git`) に存在し、REST API も webhook event も持たないため、poller が repo ごとに 3 段の HTTP 呼び出しで処理する:

1. `https://github.com/{repo}.wiki.git/info/refs?service=git-upload-pack` を打って wiki 存在検出（200 = 存在、404 = 無効化済 or 未設置 = skip）。
2. `/{repo}/wiki/_pages` HTML を scrape して page slug を列挙（`/{repo}/wiki/{slug}` 形式の link を tolerant な regex で拾う、`_pages` / `_history` / `_new` 等の特殊 pseudo-page は除外）。この index には効いてくる癖が 2 つある（issue #184）: `Home` は実在するのに列挙に現れないので無条件で union する。そして slug は page title の**不可逆な**変換で（`E. Li+language` は `E.-Li-language` に routing されるが実ファイルは `E.-Li+language.md`）、link の表示テキストを 2 つ目のファイル名候補として保持する。
3. 各 page について `https://raw.githubusercontent.com/wiki/{repo}/{name}.{ext}` から raw markup を取得（`name` は title 由来のファイル名を先に、slug を後に試す）。markup 拡張子は probe 順 (`md` → `markdown`) で検出、次回以降は前回ヒット拡張子を再利用して probe を省略。probe 集合を絞ってあるのは意図的で、1 回の miss が run の external を 1 消費するため（issue #130）。

変更検出は SHA-256 content hash（wiki git smart-HTTP を叩かないと git blob SHA は取れないため、content 直接 hash）。hash 差分のある page だけ re-embed。

**カバレッジ.** page 走査の上限は `MAX_WIKI_FETCHES_PER_REPO_PER_RUN`（既定 20）。page 単位ではなく **HTTP 試行単位**で数えるので、候補を複数持つ page が fan-out で上限を超えることはない。この予算は深い wiki より小さいため、走査は**循環し、保存された cursor から再開する** — 最後に probe した slug を `wiki:{repo}` watermark 行の `etag` 列に置くので、schema 変更は不要。結果として全 page が ceil(pages / 予算) run 以内に到達する。毎 run 列挙の先頭から舐め直す実装が、位置 20 以降を構造的に到達不能にし、77 page の wiki の大半を未索引のまま放置していた（issue #184）。`MAX_WIKI_EMBEDDINGS_PER_RUN`（既定 30）は別軸のまま — Workers AI の embed 予算の上限であって、走査の上限ではない。

**run 全体の予算.** 上に挙げた予算はすべて *repo 単位* で、`POLL_REPOS` 全体の総和は run 予算（前述）が縛る。pass は、存在の probe・`_pages` の scrape・先頭 page を賄えるときだけ始める。walk は収まらなくなった最初の page の手前で、cursor をその手前に置いたまま止まる。reap も同じように省略するか途中で止める（候補集合は縮む一方なので、見送りに費用は無い）。始められない repository は呼び出さず、cursor は前 run が残した位置のままになる。

**それでも上限に当たったとき.** binding は例外を投げて自分の名前を名乗り、枯渇は invocation の終わりまで続く。よって最初に検知した時点で run を終了する。probe 中だった page は未観測のまま cursor を動かさず、reap は丸ごと省略し、残りの repo は全て未接触で先送りする。存在の probe が枯渇で失敗したときは「wiki なし」と読まない（issue #248、issue #311）。

**観測した miss と観測していない miss は別のカウンタ.** 候補が全て 404 を返した page は観測であり `failed` に計上する。probe が *例外を投げた* page は観測ではなく — subrequest 枯渇は例外を投げる — `inconclusive` に計上する。両者は "all candidates 404" という同一の文言で報告されており、実在する 8 つの page が「無い」と読めたのはそのためである。`inconclusive` でも cursor は前進させる。その page は次の周回で再試行される一方、cursor を留めると恒久的に到達できない page 1 つが walk 全体を停止させうるからである。

**先頭 page では予算より候補リストを優先する.** 予算切れで打ち切った probe は「404 を観測した」ことにはならないので、walk は cursor を進める**手前**で break し、その page を次の pass に持ち越す（issue #185）。これが自己修復するのは、次の pass がその page の候補リストを最後まで払える場合だけで、予算が 1 page の候補数を下回ると同じ page を永久に probe し直し、walk は前進しない（issue #192）。そこで、その pass でまだ 1 page も visit していない間は候補リストを予算より優先する — 先頭 page は必ず候補を試し切り、そこでの miss は候補を全て観測した上での 404 なので failure として計上し cursor も前進させる。2 page 目以降は従来どおり厳密に予算で打ち切る。超過は 1 page の候補数 - 1 が上限（最大 3 subrequest）で、pass ごとに 1 回だけ。pass の `fetches` が予算を超えうる唯一のケースでもある。pass は、run 予算がその候補リスト全体を賄えるときだけ始まる。

**周回の完了.** 2 本目の watermark 行 `wiki-lap:{repo}` が *lap anchor* — 現在の周回がどの slug の次から始まったか — を保持する。pass は anchor の直前の page に到達した時点、つまり cursor が一周して戻ってきた時点で `wrapped: true` を返し、anchor はその page へ移動して次の周回がその次から始まる。これが admin endpoint の `done` を到達可能にしている。「この 1 回の pass で全 page を踏破した」という意味では、1 pass の fetch 予算より page 数が多い wiki で真になりようがなく、「`done` まで呼び続けろ」という手順に停止条件が無かった（issue #188）。anchor は保存した index ではなく slug 順で解決するので、周回の途中で page が増減しても desync しない。`cursor=` を明示指定した場合はその地点から新しい周回を開始する。

**孤児の削除.** 現在の `_pages` index に無い page は Vectorize / D1 FTS5 / graph edge table / structured store から削除する。候補集合は structured store **と** 実際の `search_docs` 行の和集合。store から消えているのに index には残っている page は store だけを見る差分からは見えず、これが改名済み 8 page を数ヶ月間 search から引ける状態で残した原因だった（issue #184）。影響範囲は 4 つの guard で抑える — `_pages` index が読めなかった run では削除を完全に skip（空の slug 集合は「全部消えた」ではなく「こちらが盲目」の意）、残った候補は削除前に 1 件ずつ実在を probe する（下記）、1 repo 1 run あたり削除は `MAX_WIKI_DELETIONS_PER_REPO_PER_RUN`（既定 5）・probe は `MAX_WIKI_REAP_PROBES_PER_REPO_PER_RUN`（既定 15）と枠を分けて cap、各 surface は独立に teardown して Vectorize の失敗が実際に retrieval される D1 行を取り残さないようにする。

**削除前の実在確認.** index が読めなかった場合の guard が守るのは列挙の**全面**失敗。**部分**失敗 — `_pages` が実際より少ない page を返す — は集合のレベルでは本物の削除と区別がつかず、実在する page が削除候補に混入する。1 run 5 件の cap は速度を落とすだけで、cron が繰り返す以上は止まらない。そこで確認を集合の外へ出し、page 本体に問い合わせる。候補ごとに raw content を fetch し、候補となる全 extension で 404 を実際に観測した場合にのみ削除を許可する（issue #187）。200・ネットワークエラー・その他の status はいずれも削除を見送り、`orphansWithheld` として報告する。見送りが deadlock を作ることはない — 本当に削除された page は 404 を返し続けるので、後続の run で消える。判定は page 単位なので、正当な大量削除は従来どおりの速度で進む。probe の宛先は `raw.githubusercontent` であって、描画側の `github.com/{repo}/wiki/{slug}` ではない。2026-08-01 の実測では、存在しない page は wiki の root へ 302 redirect して 200 に着地するため、不在を報告できない。コストは候補 1 件あたり extension 数（`md` / `markdown`）以下の subrequest で、walk の fetch 予算とは別枠だが run 予算の内側で、probe 枠によって 1 repo 1 run あたり 30 で頭が止まる。**見送りが消費するのは probe 枠であって削除枠ではない。** 削除枠に付けても索引の正しさは保たれるが、drain が止まる — 候補リストは安定ソートされているので、列挙が短いままの間は同じ見送り候補が毎 run 削除枠を埋め、その後ろに並ぶ「本当に削除された page」は列挙が回復するまで到達すらされない（issue #197）。そこで loop は候補リスト全体を走査し、どちらかの枠が尽きた時点で打ち切る。`orphansDeferred` は「削除枠から溢れた数」ではなく「この run で到達しなかった候補数」を表す。guard 導入前から変わらない残余の穴: title 由来のファイル名で保存された page（`E.-Li-language` → `E.-Li+language.md`）は自分の slug に対して 404 を返すが、そのファイル名を運ぶ link text は、当の page が欠けている列挙の中にしか存在しない。別軸として、候補数が索引済み page 数の半分に達した run では警告ログのみを出す — 比率では大量整理と列挙の欠損を区別できないので何も決定させず、run の形を読める状態にするだけに留める。

**即時復旧.** `POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG]` が同じ pass を明示予算（1..40、既定 20）で即時実行する。cron と cursor を共有するので互いに前進させ合う。response の `done: true` まで繰り返し呼ぶ — 1 周に必要な呼び出し回数は 1 回ではなく ceil(pages / limit) 回。`cursor=`（空）を渡すと列挙の先頭から walk（と周回）をやり直す。各 call は独立した Worker invocation なので、それぞれ独自の run 予算を持ち、`limit` の手前で止まることがある。

### 4. Embedding Pipeline

embedding model:

- `@cf/baai/bge-m3`

現行実装:

- 1024 dimensions
- cosine similarity
- issue / release は body hash で変更検出する
- documentation は blob SHA で変更検出する
- commit diff は append-only。一度 index した (commit_sha, file_path) は再計算しない

Responsibilities:

- title + body または path + content から embedding input を作る
- 安全な場合は unchanged record を skip する
- vector と metadata を Vectorize に upsert する
- 同じ content を D1 FTS5 の `search_docs` table にも upsert する（sparse 側同期、tokenizer_kind は type に応じて `nat` / `code` を自動選択）
- embedding 失敗時も次回 retry できる状態を保つ
- embed 経路では D1 FTS5 upsert 失敗は Vectorize upsert を無効化しない。保存した bodyHash が次回の試行を駆動し、次の reindex で sparse 側が reconcile される
- metadata のみの経路（body は変わらず state / labels / milestone / assignees が変わった場合）では、mirror 書き込みの失敗を best-effort 扱いに**しない**。差分検出の基準を進めずに保持し、次の poll / webhook 配信で再試行させる。基準は IssueStore の record そのものなので、失敗した mirror を追い越して基準を進めると取り残しが恒久化する — state だけの変更は、embed 経路が待っている body 変更を二度と連れてこない（issue #209）
- この経路の dense / sparse mirror は互いに独立して書く。vector が欠けている行（issue #210）でも sparse 側の state は更新される
- commit diff は 1 commit 分の file リストを batch embed（Workers AI の `text: string[]` 対応を利用）し、batch ごとに 1 回の Vectorize upsert で N vector を書き込む
- batch の切れ目は、endpoint が 1 call に課金する量 — **input 件数 × その batch の最長 input** — で決める。input の合計でも file 件数でも token 数の推定でも文字数でもない。天井は bge-m3 の documented な per-input 上限 8192 token ではなく 1 call 単位の上限であり、非公開なので `WORKERS_AI_BATCH_CONTEXT_LIMIT` として拒否応答から記録する（`3030: Max context reached 60678 tokens but model supports only 60000`）。その拒否が数えているのは合計ではなく `件数 × 最長` である。4 件の観測がいずれも input 件数で割り切れ — 18 × 3371 = 60678、17 × 3789 = 64413、20 × 4296 = 85920、16 × 4296 = 68736 — しかも後ろの 2 件は同一 commit を異なる件数で投げたもので、1 件あたりの商が 4296 のまま動かない。これが真の合計であれば、除外された 4 件が全て同一長でない限り起こりえない。endpoint は batch の各スロットを最長の input に padding し、その幅を件数分だけ課金している。1 input を測る単位はこれまで通り UTF-8 バイト数である。バイト数は token 数の近似ではなく**上界**だからで、tokenizer が作れる最も細かい分解が byte_fallback — 語彙に無い文字はその UTF-8 バイト列へ分解される — であり、1 token は入力の 1 バイト以上を必ず消費する。したがって 1 input のコストはそのバイト数に `TOKEN_OVERHEAD_PER_INPUT` を加えた値になる。この overhead が 3 なのは、model が各 input を挟む sentinel 2 個（`<s>` … `</s>`）に加え、SentencePiece の語境界マーカーが先頭 piece に併合されない場合に単独の token として現れ、入力バイトを 1 つも消費しないためである。1 batch 固定の引当てではなく input ごとに課金するのは、batch の input 件数に上限が無く、極小 input が多数並ぶ場合（そのそれぞれが自分の 3 を持つ）に固定引当てでは足りなくなるためである。これ以前の 3 つの予算はいずれも input の**合計**を縛っており、単位を 3 度替えても endpoint は同じ batch を同じ数値で拒否し続けた。1 つ目は token 数の推定で、ASCII を 3 文字/token として読むが bge-m3 が diff patch を割る密度は約 1.4 文字/token である — `+` / `-` 接頭、インデント、記号、短い識別子がいずれも細かく分割される — ため約 2.1x 楽観に振れ、実測 60678 / 64413 token の batch を「30000 token 予算に収まる」と判定して通していた（issue #241）。2 つ目は文字数で、「1 token は 1 文字以上に対応する」という前提に立っていたが、byte_fallback がまさにその前提を破る経路であり、3 バイトの日本語 1 文字が 3 token になりうる。実測では、文字数で高々 60000 と課金した batch に 68736 token が返った — 1 文字あたり 1.146 token である（issue #244）。3 つ目は UTF-8 バイト数で、これは tokenizer のどの分解よりも下にあるので楽観ではまったくなかった — それでも報告値は 1 token も動かなかった。どの単位で合計しようと、合計は endpoint の課金式に現れないからである（issue #246）。per-input 軸に残る前提は「tokenizer の NFKC 正規化が入力をバイト数で膨らませない」ことだけであり、これは互換分解を持つ文字（アラビア語の合字、CJK の組文字）を除いて成立する — 退けた前提が通常の diff テキストで破れたのとは性質が異なり、こちらは入力の大半がその稀なブロックで占められている必要がある。天井を超えた commit は chunk 全体を失敗させ、vector が載らなかった commit は diff watermark が留まる対象（issue #178）なので、その commit を飛ばすのではなく surface がそこで恒久的に停止する。しかも毎 cron 同じ commit で同じ結果になる決定論的な失敗で、同じログに同居する一過性の subrequest 超過とはそこで性質が分かれる（issue #236）。padding から、合計軸には無かった 2 つの性質が従う: 最大の input が batch 全体の単価を決めるので、小さい input の中に大きいものが 1 件混ざれば全件がその長さで課金される。したがってサイズの近いものをまとめるほど batch の効率は上がる。それでも input は与えられた順のまま扱い、並べ替えは行わない — 呼び出し側は返された境界で自分の並列配列（files / metadata）を切っており、input と返り vector の位置対応こそが upsert の前提だからである。並べ替えは call 数を減らす代わりに index 集合の返り値型と呼び出し側が持ち回る置換を要求し、しかも上の file 予算が想定している最悪ケースには何も効かない。天井の下に margin は取らない — 構成上成立する上界に margin が買えるものは残っておらず、batch が 1 つ増えるごとに subrequest を 2 つ消費し、この worker は既に invocation 予算を超過しているためである。天井ちょうどは許容する。拒否応答が名指すのは天井を厳密に超えた課金額だからである。単独で予算を超える input はそのまま単独で送る — さらに削るのは truncate 軸（`MAX_EMBEDDING_INPUT_CHARS`）の仕事であり、落とせばその file が索引から消えるため。その truncate が 1 input を 8000 文字＝最大 24000 バイトに抑えるので `2 × 24003 = 48006` は天井に収まり、payload の中身によらず 1 batch は最低 2 file を保持する。これが poller の per-file subrequest 見積りが立っている床である。合計軸から移っても この床は動かない: 2 つの式は input が等長の batch では厳密に一致し、床を読み取るのはまさにその場合であり、上の file 予算が 1 file あたりちょうど 3 subrequest として引き続き賄っている

**索引欠落の修復.** watermark の修正は漏れを止めるだけで、既に空いた穴は埋まらない — 取り残された項目が再 fetch されるのは `updated_at` が動いたときだけで、閉じた履歴はもう動かない。`POST /admin/backfill-issue-index?repo=owner/repo`（installation guide 参照）が欠落そのものを走査する。repository の issue 番号空間は密かつ有界なので、`search_docs` に issue / PR 行が無い番号がそのまま欠落集合であり、数値 cursor が「どこまで走査したか」を厳密に表せる。同じ集合を時刻 cursor で辿ると、欠陥が突いた順序をそのまま持ち込むことになる。GitHub 側に既に無い番号（削除・transfer 済み）は 404 を返すので、retry せず計上のみ。取り込みは body-hash 判定を強制的に飛ばす: 候補はいずれも retrieval surface が欠けていると分かっている項目であり、hash が一致していると（embed 成功後に FTS5 mirror が失敗した行がこの状態になる）そのまま恒久的に skip されてしまうため。state 修復と違いこちらは embed を伴い、1 候補ごとに取り込み fan-out の全額がかかるので、呼び出し側が batch を跨いで sweep を進める。`dry_run=true` は予算を使わずに欠落量だけを測る。sweep は poller の watermark と同じ不変条件に従う: **取り込みそこねた最初の候補を cursor が追い越さない。** これにより 1 call の上限を大きく取りすぎたときの代償は 1 回分の無駄な呼び出しであって取りこぼしではなく、結果が「上限値が subrequest 予算をどれだけ正確に写しているか」に依存しなくなる（issue #216）。GitHub 側に既に無い番号は例外 — 誰が何回試しても取り込めないので、そこで止めると retry の境界にならず sweep が停止する。トレードオフは poller と同じで、恒久的に失敗する候補があると sweep は止まる。ただしそれは応答に現れる（`nextCursor` が渡した `cursor` と同じ値で返る）し、この endpoint は cron ではなく人間 / AI が駆動するので、詰まった番号を手動の `cursor` 指定で越えられる。

**取り残した state の修復.** 上の順序欠陥が残した行は、生きている項目として検索に出続ける。通常の poll では到達できない — 差分検出の基準がすでに GitHub と一致しているため。`POST /admin/backfill-issue-state?repo=owner/repo`（installation guide 参照）が repository 単位でこれを揃える。ページングした `state=open` 一覧を正とし、そこに無い索引済み `open` 行を dense / sparse 両側で `closed` にする。再 embed は伴わない（dense 側は既存の値をそのまま再 upsert し、`state` だけ差し替える）。修復は一方向（`open` → `closed`）で、欠陥が生んだ方向に一致する。open 一覧が打ち切られる場合は何もせず中断する — 「一覧に無いこと」が close の根拠だから。

### 5. Vector Store (Dense)

Vectorize は hybrid retrieval の dense 側を担う。次の metadata を伴う semantic embedding を保持する。

- repository
- item type（`issue` / `pull_request` / `release` / `doc` / `diff`）
- state
- labels（個別スロット label_0..3 + CSV フォールバック）
- milestone
- assignees（個別スロット assignee_0..1 + CSV フォールバック）
- update timestamp
- release tag name
- documentation path
- commit SHA / file path / file status / commit date / commit author / blob SHA（diff only）

fresh install向けmetadata index割当（platform上限10枠）:

- Pre-filter 対応: repo, type, state, milestone, doc_path
- 将来の pre-filter 用に格納: label_0, label_1, label_2, label_3, assignee_0

`assignee_1` は vector metadata に保存し続け、現行 post-filter からも利用できるが、metadata index は持たない。platform の10枠上限に対する優先順位として、未使用だった将来用 `assignee_1` pre-filter 枠を `doc_path` へ振り替え、directory 単位の文書検索が ranking 前に dense 候補母集合を絞れるようにする。

Vectorize の metadata filter はフィールド間で AND のみサポートし、OR は非対応。`label_0 = "bug" OR label_1 = "bug"` のようなクエリは表現できない。そのため labels / assignees は overfetch + post-filter で recall を改善している。Vectorize が OR または `$in`-across-fields をサポートした時点で、個別フィールドは即座に pre-filter 化可能。

**vector ID 体系.** ID は `{prefix}:{base64url(sha256(NUL 区切りで連結した parts))}` — surface ごとの短い prefix と 43 文字の digest で、Vectorize の 64 byte 上限に対して 45〜46 byte。hash 化したのは、それ以前の平文形式（`{repo}#doc-{path}`）が長い path で上限を超えたため。2026 年 4 月に置き換えた（`215e2e2` / PR #84）。

**移行前世代.** 平文形式で書かれたベクトルは、どの削除経路からも到達できない — いずれも現行 ID を計算するため。index に残り続け、移行前の内容のまま dense 検索に出て、同じファイルの現行行から候補枠を 1 つ奪う。ファイルを削除しても現行世代の行が reap されるだけである（issue #204）。`POST /admin/purge-legacy-vectors?repo=owner/repo`（installation guide を参照）が repository ごとにこれを畳む。旧 ID は path から決定的に定まるので、孤児集合を repository tree から組み直し — すでに削除済みで worker 側からは列挙できない path は明示 `paths` で補い — 上限付きのバッチで削除する。再 embed は伴わない。削除呼び出しに渡すのは組み直した旧 ID だけであり、64 byte 上限を超える ID は送らずに落とす（upsert 時点で弾かれており、対応するベクトルが存在しないため）。残差は増えずに閉じている（旧形式の書き込みは移行時点で止まっている）ので、この purge は repository ごとに一回性であって定期実行ではない。

vector store は semantic retrieval layer であり、canonical state store ではない。

### 6. Full-Text Index (Sparse, D1 FTS5 / BM25)

D1 の FTS5 virtual table は hybrid retrieval の sparse 側を担う。

採用理由:

- dense-only retrieval はコード識別子、固有名詞、SHA、exact term などの sparse 情報で recall を落とす構造弱点が既知
- 2026 時点の業界標準では hybrid search が production baseline (reranker は併用例もある別階層)
- Cloudflare D1 は SQLite FTS5 pre-compiled、BM25 ranking 内蔵、Workers から virtual table として利用可能

Schema 概要:

- `search_docs` — external content table（source of truth、vector_id を primary key）。索引対象テキストを 2 列で持つ: `content` が生本文、`content_fts` が分かち書き済み本文
- `search_docs_nat_fts_v3` — porter + unicode61 tokenizer の稼働中 FTS5 virtual table（自然言語: issue / PR / release / doc / wiki_doc / comment / review）。external content は `content_fts`
- `search_docs_code_fts_v2` — trigram tokenizer の稼働中 FTS5 virtual table（コード / SHA / identifier: diff）。external content は生の `content`。旧世代（nat v2 および v1 の 2 table）は過去の corruption を修復時に触らないため残すが、query / update 対象にはしない

tokenizer 選択:

- `porter` — 自然言語の stem matching に適する
- `trigram` — SHA prefix、CamelCase、file path などの部分一致に適する
- tokenizer_kind 列で row をどちらの virtual table に振り分けるか決定
- 各稼働中 FTS table は `search_docs` の tokenizer-filtered view を external-content relation に指定し、宣言上の content row 集合と実際の index row 集合を一致させる。trigger で自動 sync し、すべての分岐を `tokenizer_kind` で guard して、各 row は片方の FTS5 table にだけ insert / delete する。索引したことのない反対側 tokenizer に FTS5 `delete` command を送ることは禁止する（external-content index が壊れるため）
- 復旧時は新しい FTS generation を作り、`WHERE tokenizer_kind = ...` で各 table を個別 backfill する。FTS5 `rebuild` は全 `search_docs` row を各 tokenizer に流して同じ分離不変条件を壊すため使用しない

分かち書き（自然文側）:

- `unicode61` は非英数字でしか token を切らない。日本語には区切り記号が無いため仮名漢字の連なりが丸ごと 1 token になり、日本語の句クエリは何にも当たらない。本 corpus の大半が日本語であるため、hybrid retrieval が実質 dense 単独に退化していた
- D1 はカスタム tokenizer を読み込めない（`tokenize = 'icu'` は `no such tokenizer: icu` で失敗する）。したがって語境界は SQLite に渡る前に挿入する必要がある
- 分割には `Intl.Segmenter`（workerd 同梱、依存追加なし）を使う。索引側と検索側の両方で走らせる: 取り込み経路は分かち書き済み本文を `content_fts` に格納し、検索経路は分かち書き済みクエリから nat 側の `MATCH` 文字列を組む。**対称性が正しさの条件**である。カタカナ語などは誤分割するが、クエリ側も同じ誤分割を通るため、劣化するのは精度だけで再現率は落ちない
- CJK を含まないテキストは素通しするため、英語の挙動は前世代と byte 単位で同一
- nat 分岐と code 分岐は同一クエリから**別々の** `MATCH` 文字列を組む（nat = 分かち書き後、code = 生。挿入した空白は trigram の部分一致を壊すため）
- `content` を生のまま保持するのは、reranker の入力であり、かつ trigram index の索引対象であるため
- migration 0006 は `content_fts` を `content` のコピーで初期化することしかできない（分かち書きは JS にしか存在しない）。既存 row の再分割は `POST /admin/backfill-fts-segments` が `rowid` cursor でバッチ実行する。分かち書き済みの row は書き込まずに skip するため idempotent で、中断しても先頭から再実行できる

クエリ長の階層化（nat 側）:

- 全トークンを要求する連言 `MATCH` は、クエリが長くなるほど満たすのが単調に難しくなる。本番で同一の索引済み文書に対し実測すると、3 トークンで候補 3 件、約 12 トークンで 2 件、約 17 トークンで 0 件だった。自然文の問いはまさにこの帯域に入るため、hybrid の sparse 側が実効していたのは短い単語列に対してだけだった
- この崖は言語非依存である。日本語は分かち書きで助詞が独立トークンになるぶん早く到達するが、英語の長文クエリでも落ちる。したがって対処も言語非依存にする（stopword / 助詞のリストは持たない）
- nat 側は strict（全トークン）と relaxed（いずれかのトークン）の **2 本**の `MATCH` 文字列を、同一 UNION の別 arm として `tier` 列付きで発行し、BM25 score より先に tier で並べる。strict の hit は従来と同じ順位を保ち、relaxed はその下に追加されるだけなので、短いクエリの precision は退行しない。relaxed が見えるのは strict が `topK` を埋めきれなかった分だけ——それが崖そのものである。クエリ長の閾値は不要
- relaxed 側の precision は BM25 が担う。IDF 重みが「より多くの・よりレアな語を含む文書」を上位に置き、高頻度の機能語（`の` / `は` / `the` / `of`）の寄与をほぼ 0 にする。stopword リストがやるはずの仕事を、リストを持たずに ranker がやる
- 2 tier を「AND が 0 件なら OR で再試行」ではなく単一 statement に載せるのは、再試行形式が D1 への往復を 1 回増やすうえ、実測の中間帯（約 12 トークンで弱い 2 件）を改善しないため。受容したコスト: relaxed arm は全クエリトークンの posting list を辿るので、長いクエリでは従来より読む row が増える。問題化した場合の次の手は `fts5vocab` table を使った IDF ベースの語の刈り込みであり、手書きの stopword リストではない
- 同一文書が両 tier から返り得るため、`topK` で切る前に `vector_id` で重複排除する（tier が良い方、次に score が良い方を残す）
- code（trigram）arm は strict のまま。識別子の部分一致は同じ崖を持たない

vector_id は Vectorize 側と同一（deterministic SHA-256 ベース）で、RRF 合成時に dense hit と sparse hit を追加 round-trip なしで join できる。

Vectorize metadata filter と同じく、`repo` / `type` / `state` / `milestone` は SQL WHERE 句で pre-filter する。

BM25 ranking 関数 `bm25(<fts_table>)` で score を取得する。値が小さいほど good match。RRF 合成では rank に変換する。

### 7. Structured State Store

Durable Object + SQLite は次の structured record を保持する。

- issue / pull request
- release
- documentation file state（repo `docs/` 等の `.md` ファイル）
- GitHub Wiki page state（page slug、拡張子、content hash）
- commit diff file state（1 row = 1 file-in-commit）
- polling watermark

この store は次を支える。

- `search` の時系列 activity scan（query が空または省略された場合）
- semantic search hit の enrichment

**recency window.** `/recent*` 系 endpoint は、各 surface 自身の timestamp 列（`updated_at` / `published_at` / `commit_date`）に対する半開区間 `[since, until)` を新しい順・最大 `limit` 件で読む。同じ時刻の行は主キーの順に並べ、`after` で指した行の後ろから読み続けられる。両端とも SQL の条件である。`until` を返り値側で後置フィルタすると古い窓に到達できない——cap が先に最新側を取り、フィルタがそれを全部落とすため、数千行ある窓でも 0 件に見える（issue #194）。endpoint あたりの cap は subrequest / D1 読み取り予算の境界として維持するが、これは「窓を置き換える」ものではなく「窓の中を打ち切る」ものになった。

### 8. Graph Index（D1 `doc_edges`）

3 種類の関係を索引化する additive なグラフ層。判断知（Decision Structure = wiki の kebab エントリ）同士の言及、Issue / PR 本文の `## Related Issues` に書かれた型付きの関係（issue #305）、その本文が引用しているほかの Issue / PR（issue #404）である。dense（Vectorize）/ sparse（FTS5）に並ぶ第3の surface で、**辿るのは明示的に求められたとき（`graph_expand`）だけ**。既定の検索は `cited_results` のために 1 段だけ読み、`results` には影響させない。Liplus-Project/liplus-language#2257 以降、新しい判断は wiki ではなく Issue のコメントと `## Related Issues` に残る。既存の wiki は読み取り専用として残るので、その言及エッジも残す。

- **スキーマ**: `doc_edges(src_vector_id, dst_vector_id, repo, src_slug, dst_slug, edge_kind, updated_at)`（`migrations/0002_graph_edges.sql`）。src/dst は決定的 vector_id で、言及エッジは wiki の vector_id（`wikiDocVectorId`）、関係エッジは issue / PR の vector_id（`vectorId`）。2 つの由来が端点の方式を共有することはない。`edge_kind` は元から自由文字列の列なので、スキーマ変更は要らなかった。
- **エッジ抽出**: wiki ページ index 時（`processAndUpsertWikiDoc`）、同 repo の既知 wiki slug が本文に出現したら A→B の "mention" エッジを生成（`src/graph.ts` の `indexWikiEdges`）。**決定的 slug-match（LLM 不要・ロスなし）**。dst は計算で求まるので未 index でも記録可（dangling 可）。
- **関係エッジ（issue #305）**: Issue / PR 本文が embed されたとき（cron poller の `processIssues` と `issues` / `pull_request` webhook、どちらも `embedded: true` のとき）、`indexIssueEdges` がその item から出るエッジを今の本文の宣言で置き換える。対象範囲は `## Related Issues` 見出しから次の見出しまでで、コードフェンスの中は読まない。`- <relation>: <owner/repo>#<n> — ...` か `- <relation>: #<n> — ...` の形の行 1 つが 1 本のエッジになり、`edge_kind` は関係ラベルそのもの。読むラベルは `similar` / `previously-solved` / `failed-approach` / `supersedes` / `depends-on` の 5 つだけで、それ以外の語は関係ではないのでエッジを作らない。`#<n>` だけなら元の Issue と同じリポジトリとして扱い、大文字小文字だけ違うリポジトリ名は元の表記にそろえる。自分自身への参照は捨てる。主キーが (src, dst) なので、同じ相手を 2 行で書いたときは先の行の関係を残す。`src_slug` / `dst_slug` は `owner/repo#n`、行の `repo` は元の Issue のリポジトリ（相手が別リポジトリでも同じ）。抽出は文字列の照合だけで、LLM は使わない。本文の編集で行が変わったり消えたりすれば、同じ delete-then-insert で古いエッジが消える。メタデータだけの変更ではエッジに触れない。エッジの書き込みは wiki の言及エッジと同じく best-effort で、失敗はログに残すが取り込み自体は失敗にしない。
- **引用エッジと `cited_results`（issue #404）**: `indexIssueEdges` は、型付きの行のほかに本文が参照している Issue / PR も `cites` エッジとして記録する。search mode は、上位の Issue / PR 5 件が引用している Issue / PR を 5 件まで、スコアを持たない別配列 `cited_results` で返す。要求は [関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md) R-8・R-9。
- **traversal**: `queryNeighbors` が `WITH RECURSIVE`（標準 SQLite、拡張不要）で seed の 1–2 hop neighbor を、`cites` エッジを除いて無向に辿る。seed は結果の行の vector ID に、コメント・レビューの行ごとにその Issue / PR の `vectorId(repo, number)` を足したもの（`graphSeeds`、issue #307）。関係エッジは item に付くので、コメントが最上位だとそれ以外ではどのエッジにも届かない。seed は足した item も含めて neighbor として返さず、その `graph_from` は `owner/repo#n`。
- **retrieval 統合**: `search` の `graph_expand`（既定 false）/ `graph_hops`（既定 1）。true の時のみ、RRF 後の最終結果を seed に neighbor を辿り、関連 wiki ページと Issue / PR を **独立した軸**として返す — `results` とは別の `graph_results` 配列であり、`results` には混ぜない（issue #234）。**false の時は辿らず、`graph_results` フィールド自体が存在しない**。
- **Issue / PR の行（issue #316）**: `graph_results` の Issue / PR の行は、`url` = `https://github.com/<owner/repo>/issues/<n>`（キーワード軸と同じ形）、`title` = IssueStore に保存されたタイトル（無ければ `owner/repo#n`。取得に失敗しても検索は失敗しない）、`graph_from` = seed の `owner/repo#n` を持つ。wiki の行は変わらない。
- **経路の検証（issue #316）**: エッジは、辿った両側の索引済み node が向きを問わず一致するときだけ強化できる。`mention` は、両方の node がエッジの `repo` の wiki ページで、slug が両端と一致すること。関係ラベルのエッジは、両方の node が Issue / PR で、`owner/repo#n` が両端と一致し、src 側の node がエッジの `repo` にあること。dst は別リポジトリでもよい。それ以外の種類や不一致があれば、その経路全体を除外する。2 つの由来は強度キー `[repo, src_slug, dst_slug, edge_kind]` を共有するが、`edge_kind` の値が重ならないので衝突しない。
- **軸の分離（issue #234）**: 関係性軸には関連度スコアが無い。`doc_edges` にエッジ重みは無く、走査は hop 順のみだからである。単一順位へ融合するには共通尺度が要るため、以前は `score: 0` を付けて `results` の末尾に置いていた。消費側からはそれが「ランカーが 0 と評価した候補」と区別できず、結果として関係性由来の候補は順位競争に参加できなかった。対処はスコアの新設ではなく融合の停止である。独立した配列の中では `graph_hop` 昇順が軸内順序として十分に意味を持つ（1 hop は 2 hop より近い）ので、共通尺度は不要になる。この軸の要素は識別情報と `graph_hop` / `graph_from` を持ち、スコア系フィールドは**持たない** — スコアが無いことは 0 点ではない。`count` はキーワード軸の件数、`graph_neighbors` は関係性軸の件数を数える。消費側の triage 指針は tool description に明記する — 両軸に出現＝独立した二経路の一致で最優先、キーワードのみ＝語の一致、関係性のみ＝語彙は一致しないが構造的に近い。一般化すると、**単一の融合済みランキングには軸ごとの健全性を報告する場所が無い**。日本語句クエリで sparse 側が候補ゼロになる事象（#180）が `fusion` を単一ランカーに切り替えて初めて検出されたのと同じ性質である。
- **delete fan-out**: wiki ページ削除時と、`issues` / `pull_request` webhook の `deleted` 配信時（issue #305）に `deleteEdgesForVector`（当該 vector を端点に持つエッジを両方向とも除去。自分から出るエッジと、他の item から自分へ向くエッジ）。repository docs 側の削除はこれを呼ばない — doc vector ID はここの端点になりえないため（issue #203）。
- **backfill**: `POST /admin/backfill-edges?repo=owner/repo`（GITHUB_TOKEN ヘッダ）。既存 index 済み wiki の content から一括抽出（GitHub 再取得不要）。`kind=issue` を付けると（issue #307）、保存済みの Issue / PR 本文から関係エッジと `cites` エッジを作り直す。1 回の呼び出しで `rowid` カーソルの 1 バッチ（`cursor`・`limit`、`nextCursor`・`done` を返す）を処理するので、issue #305 より前に index された Issue / PR も本文の変更を待たずにエッジが入る。保存されたテキストは `title + "\n\n" + body` で、最初の空行の後を本文として読む。保存テキストが埋め込み入力の上限に達した item は飛ばす（`truncatedSkipped`）。切れた部分に節があると、delete-then-insert が本文全体から書かれたエッジを消すため。
- **評価**: 本番 ship 後の実運用観測（judgment-learning が関連判断を拾えるか）。offline eval harness は作らない。

## Retrieval Model

retrieval layer は hybrid search（dense + sparse）+ cross-encoder rerank + structured filter を 3 段で支える（2026 production baseline）。

### 3-tier Hybrid Retrieval (default)

想定フロー:

1. query の embedding を Workers AI BGE-M3 で生成
2. structured params から Vectorize filter（dense 側）と D1 SQL WHERE（sparse 側）を同時構築（repo, state, type, milestone と文書 `path_prefix` は両側で pre-filter）
3. 内部 topK を常にオーバーフェッチ（requestedTopK × 5, max 50）。条件なしなのは、8 の entity 集約がどの経路でも複数行を 1 件に畳むため、rerank 無効時でも候補プールが top_k を上回っていなければ要求件数を満たせないからである。reranker は最大 50 件まで処理
4. dense (Vectorize.query) と sparse (D1 FTS5 MATCH + BM25) を並列実行
5. 両 ranker の結果を Reciprocal Rank Fusion（RRF、k=60）で合成
6. 合成後の rank 順に、labels（AND ロジック、個別フィールド + CSV フォールバック）と assignee を post-filter
7. reranker 有効時（default ON）は post-filter 後の候補を `@cf/baai/bge-reranker-base` で re-score し、reranker score 降順に並び替え
8. 同一 entity を指す行を畳み、最上位の行を代表にする（Entity Aggregation 参照）
9. requestedTopK にトリムして structured context と共に返す

#### Reciprocal Rank Fusion (RRF)

RRF 公式:

```
score(d) = sum_over_rankers ( 1 / (k + rank_r(d)) )
```

- k = 60（Cormack et al. 2009 の canonical 値、Elasticsearch / Vespa / Milvus などの production default）
- rank_r(d) は ranker r における document d の 1-based rank（その ranker にヒットしていない場合は contribution 0）
- dense と sparse で score の scale が非互換でも、rank に正規化することで合成可能
- 片側にしかヒットしない document も部分点を得られる（recall boost）

### Cross-encoder Reranker

3 段目の reranker は `@cf/baai/bge-reranker-base`（Workers AI）を使用する。

採用理由:

- 2026 業界標準で reranker は production baseline の必須層（hybrid + reranker）。Cloudflare AI Search 公式 (2026-04-16) も `@cf/baai/bge-reranker-base` を rerank primitive として組み込み済
- bi-encoder（BGE-M3）と sparse BM25 は recall 向上には強いが、precision@k では cross-encoder に劣る。RRF で fuse した上位候補を cross-encoder で re-rank することで precision を底上げできる
- 既存 BGE-M3 embedding と同じ `env.AI` primitive で呼び出せるため追加 binding 不要

実装制約と既知の限界:

- bge-reranker-base は context window 512 tokens（BAAI 元仕様）。`(query, candidate content)` pair が超過しないよう char-budget ベースで truncate（query 200 chars 上限、pair 合計 1700 chars 上限）
- diff 候補は sparse 本文と D1 補完本文の両経路で、query に応じた同じ content 枠を使う。既存の取り込み上限8000文字未満の保存本文だけを対象とする。上限到達本文は真の境界が失われた可能性があるため、path/hunkの引用が一意に残っていてもraw prefixを維持する。`type=diff` と `file_path` が保存形式 `commitMessage + "\n\n" + filePath + "\n\n" + patch` の境界に一意に一致し、後続 patch が完全な unified-diff hunk header で始まる場合、path 全体・最大120文字の commit 先頭行・patch の先頭をこの順で渡す。path・headline・区切りの合計を content 枠の半分以下に抑え、半分以上を patch に確保する（短い patch は存在する分だけ）。境界欠落・不一致・曖昧、空または認識不能な patch、配分内に収まらない長い path は従来の有界 raw prefix に戻す。既定 diff rerank 入力だけが変わり、ingestion・embedding/index bytes・ID・schema は維持する。再index や追加 GitHub/モデル呼び出しは不要。取り込み時に失った patch の復元、異なる score、検索品質向上の実測は保証しない。非diff と `doc_context=matched` の入力は従来どおり。
- Workers AI は `contexts[].text` に length >= 1 を要求（エラー 5006: "Length of '/contexts/N/text' must be >= 1 not met"）。呼び出し時点で content が空のままの候補は rerank 入力から除外する（残った件数が 0 / 1 の場合は AI 呼び出しをスキップし、fusion 順のまま返す）
- reranker 入力の本文は 2 系統から供給する。sparse（FTS5）hit を持つ候補は本文を inline で保持している。dense-only 候補は FTS row が無いため、D1 `search_docs` から `vector_id IN (...)` の一括クエリ 1 回で本文を補完する（1 件ずつの fan-out はしない）。最も顕著だったのは nat index を分かち書きする前の日本語 query で、FTS5 のトークン化で BM25 hit が 0 件になり全候補が dense-only になるため、補完が無いと候補集合が空本文のまま reranker に渡り cross-encoder が一度も動かなかった。分かち書きでこの原因は解消したが、sparse 側が取りこぼした候補は依然として本文を持たずに届くので、補完自体は引き続き必要である。補完中の D1 失敗は致命的に扱わず、既に得られている本文だけで検索を継続する
- `rerank_applied: true` は、実際に 1 件以上へ reranker score が付与された場合にのみ報告する。空の reranker 結果（スコア可能な本文が 0 件）は失敗と同じ扱いで、fusion 順を維持し `rerank_applied: false` とする。不変条件: `rerank_applied: true` なら必ず 1 件以上の `rerank_score` が non-null
- reranker は最大 50 件 / 1 検索（Workers AI Free tier 10,000 neurons/day と業界中央値の整合点）
- bge-reranker-base は英語ベース・多言語非対応。日本語 issue/PR では精度低下リスクあり（runtime 観察対象、将来的に bge-reranker-v2-m3 提供開始時または外部 reranker への切替を別 issue で検討）。上記の dense-only 本文補完は cross-encoder を「動かす」ためのものであって、モデルを多言語対応にするものではない。順位品質は別軸のまま
- reranker 呼び出し失敗・想定外レスポンス時は graceful fallback（fusion 順を維持、`rerank_applied: false` で通知）

呼び出しコスト試算:

- Workers AI 公式単価: bge-reranker-base = 283 neurons/M tokens
- 1 検索あたり試算: 約 7.5 neurons (query 30 tokens + 候補 50 件 × 平均 500 tokens, embedding 含む)
- Free tier 10,000 neurons/day で約 1,300 検索/day 上限
- neuron 実測値はレスポンスに `usage` フィールドが含まれる場合に取得し、理論試算と照合する（公式未文書化のため存在しない場合は黙ってスキップ）

### Entity Aggregation

1 つの実体が複数行として索引される。ファイルは `doc` 行 + それを触った commit の数だけの `diff` 行、issue は本体 + コメント数だけの `issue_comment` 行、PR は本体 + `pr_review` / `pr_review_comment` 行。これらが同一の `top_k` プールで枠を奪い合う。本番索引での実測（2026-08-01、`top_k: 10`、rrf + rerank）では独立した情報は 10 枠中 6 前後、`dense_only` では 5 枠中 3 枠が同一ファイルだった。

diff を索引し続けるのは意図的である——diff は判断履歴そのものであり、変更を commit diff として持つ設計が索引の容量を抑えている。したがって畳むのは表示段（fusion / rerank / time sort の後、trim の手前）であって索引側ではない。

**同一実体の定義.** 実体とはその行が指している対象（referent）であって、その行を生んだ作業（event）ではない。

| 行 | key | 畳む |
|---|---|---|
| ファイルの `doc` 行 + 複数 commit の `diff` 行 | `file:{repo}:{doc_path ?? file_path}` | する |
| issue + その `issue_comment` 行 | `thread:{repo}:{number}` | する |
| PR + その `pr_review` / `pr_review_comment` 行 | `thread:{repo}:{number}` | する |
| 同一 commit が触った別々のファイル | — | **しない** |
| issue と、それを閉じる PR | — | **しない** |
| 同一ソースファイルの他 repo への複製 | — | **しない** |

同じ対象の複数の版を畳んでも対象の数は減らないので、集約が独立した情報を隠すことはない。一方「作業」で畳むと、1 つの commit が触った別々のファイルが 1 枠になり、実際に独立した対象が隠れる。だから key はパスを持ち commit SHA を持たない。issue と、それを閉じる PR も 2 実体のまま残す——同一の作業単位ではあるが、両者を結ぶ `Closes #N` は索引に無く、入れるには索引側の変更が要る。

repo 横断の複製（Li+ source が各 user repo の `.claude/` に複製されている件）は対象外。同一と判定するには内容 hash を索引に持たせるか、パスの正規化ヒューリスティクスを置くかが要る。前者は索引側の変更で、後者は本当に別物のファイルを誤って畳む。加えて配布先が古い場合はその差異自体が情報である。

`wiki_doc` / `release` は 1 実体 1 行なので行の identity を key にし、畳まれることはない。

**代表の選び方.** fusion / rerank / time sort 後の順位が最上位の行。最新版は固定**しない**。これが「いつ変わったか」を問うクエリへの答えを残す: そのクエリでは該当する古い `diff` が最上位に来るので、それが代表として残る。最新版固定だと答えそのものが消える。

**返却形式.** `top_k` は実体の数で数えるので、10 を要求した呼び出し側には独立実体 10 件が返る。他の行を吸収した代表 item にはフィールドが 1 つ増える。畳んだ行は参照として付され、捨てられない:

```json
{
  "...": "(代表 item の既存フィールド)",
  "same_entity": {
    "count": 3,
    "others": [
      { "type": "diff", "url": "...", "updated_at": "...", "score": 0.0161, "commit_sha": "601aa38" }
    ]
  }
}
```

`count` は代表を含むので必ず 2 以上。1 件以上畳んだ場合のみ付く。フィールド追加であって既存フィールドの変更ではないので、無視する client には集約前と同じ形に見える。

### 切替オプション

`search` の `fusion` パラメータで retrieval mode を切り替え可能:

- `rrf` (default) — dense + sparse を RRF で合成
- `dense_only` — Vectorize のみ（debug、semantic 特化クエリ）
- `sparse_only` — D1 FTS5 BM25 のみ（debug、exact term / identifier クエリ）

**literal query の案内（`hint`、issue #251）.** `fusion` を省略し、trim 後の search mode の query が literal トークン1個のとき、応答に `hint: { reason: "literal_query", suggest: { fusion: "sparse_only" }, message }` を付ける。literal トークンは次のいずれか1つに完全一致するもの: `#N`（`#` の後に ASCII 数字）、ASCII 数字のみ、数字を1文字以上含む 7〜40 文字の16進文字列（大文字小文字不問）。それ以外——複数トークン、前後に語が付いたトークン、`defaced` のような16進英字だけの単語——には付けない。`fusion` を明示した呼び出し（`rrf` を含む）、scan mode、stored-content fetch には付けない。このフィールドは案内だけで、件数・順位・スコア・既定の融合は `fusion: "rrf"` を明示した呼び出しと同じである。既定の rrf 呼び出しは literal query に対して最悪の見え方をする: 正解が sparse rank 1 にいても、トークンを含まない dense 側の近傍が同じ結果集合に混ざり、呼び出し側が正解を素通りする。同じ query に `sparse_only` を与えると正解と残りの差が桁違いに開く。tool description には対応する用途→パラメータの1行（exact な文字列 -> `fusion: "sparse_only"`）を載せる。`fusion` の入力 schema は `default` を宣言しない。省略と明示の `rrf` を区別するためで、省略は handler 側で `rrf` に解決する。

`rerank` パラメータで cross-encoder rerank を切り替え可能:

- `true` (default) — RRF 合成後に bge-reranker-base で re-score
- `false` — rerank skip（faster、Workers AI rerank cost なし。短い識別子クエリで lexical match が決定的な場合や debug に推奨）

この retrieval layer の目的は keyword match ではなく working state の復元である。3 段化の意図は、BGE-M3 の semantic 表現が弱い短い識別子・SHA prefix・固有名詞で sparse がカバーし、RRF で recall を確保しつつ、cross-encoder で precision を底上げすることにある。

## MCP Tools

検索用の entry point は `search`。#104 / #105 で旧 4 tool を `search_issues` に統合し、#126 で `search` に改名した。mode をパラメータ集合で表現し、関連する取得用途を同じ tool から利用できる形にしている。

- `list_recent_activity` は、空または省略した `query` と `sort`（`updated_desc` / `created_desc`）、`since` / `until` による activity scan に吸収した。
- `get_doc_content` は、doc / wiki_doc 結果へ本文を inline する `include_content` に吸収した。
- `get_issue_context` の live issue / PR 集約は廃止した。索引済み snapshot で足りる用途は `search` で扱い、最新の GitHub state が必要な場合は `gh` または webhook MCP で補う。linked PR、branch、CI、sub-issue、related release の live 集約を `search` が再現する保証はない。

これらの旧 tool は現在公開していない。現在の tool surface には feedback 用の `memory_history`、`record_source_use`、`record_outcome` もあり、契約は [検索 feedback memory](2-feedback-memory.ja.md) に定義する。

### `search`

Purpose:

- issue / pull request / release / documentation / commit diff を **3-tier hybrid search**（dense + sparse BM25 → RRF 合成 → cross-encoder rerank）で引く
- `type: "diff"` 指定で判断履歴（削除済みファイル・非 .md 拡張子を含む）を引ける

Parameters:

- `query` optional — `vector_ids` 未指定で空または省略すると activity scan
- `repo` optional
- `state` optional
- `labels` optional
- `milestone` optional
- `assignee` optional
- `type` optional
- `top_k` optional
- `fusion` optional — `rrf` (default) / `dense_only` / `sparse_only`
- `rerank` optional — `true` (default) / `false`
- `sort` optional — `relevance` / `updated_desc` / `created_desc`（省略時は search mode で `relevance`、scan mode で `updated_desc`）。空でない `query` があるときの `created_desc` は更新時刻で並ぶ
- `include_content` optional — doc / wiki_doc の live 本文を inline（既定 false）
- `since` / `until` optional — 半開区間 `[since, until)` の時間窓
- `cursor` optional — scan mode で、前の応答の `next_cursor`。次のページを読む
- `vector_ids` optional — 保存済み本文の取得。下記参照

Returns:

- repository、type、state、labels、milestone、assignees、URL、RRF fused score を含む ranked match
- search mode の全 result（および `same_entity.others` の各要素）に `vector_id` — その行の索引キーであり、`vector_ids` が取る取っ手。scan mode の行は持たない
- 追加 debug フィールド: `dense_score`、`sparse_score`、`dense_rank`、`sparse_rank`、`rerank_score`（rerank 無効時または fallback 時は null）
- 同一実体の他の行を吸収した結果には `same_entity`（Entity Aggregation 参照）。`top_k` は行数ではなく実体数で数える
- top-level metadata: `fusion`、`dense_candidates`、`sparse_candidates`、`rerank_requested`、`rerank_applied`、`filters_unmatched`
- `hint`（search mode で、`fusion` 省略かつ literal トークン1個の query のときだけ）— 切替オプションの「literal query の案内」参照

**フィルタ不成立（`filters_unmatched`）.** `repo` はフルスラッグ（`owner/repo`）の完全一致である——dense 側は Vectorize metadata の `$eq`、sparse 側は `d.repo = ?`。`path_prefix` は repository-relative path が指定 directory prefix で始まる doc 行を選ぶ。短いリポジトリ名や、doc 行を1件も選ばない path prefix を渡すと、返るレスポンスは「本当にヒットが無かった」場合と同じ形になる。`filters_unmatched` がこの2つを分ける: search / scan mode では常に存在し、`[]` は確認できた不一致がないことを意味し（プローブ失敗は一致の証明ではない）、名前が載っていればそのフィルタの母集合が空、すなわち誤っているのはクエリではなくフィルタの値である。

区別にフィールドを割く理由は、エージェンティックな多段検索が silent zero のコストを反転させるからである。単発検索ならゼロは呼び出し側が見に行く行き止まりだが、検索ループの中では「この角度には何も無かった」という正常な中間結果として消費されて次へ回る。フィルタ不成立が表に出ないまま、クエリ予算を1回分、偽陰性に使って終わる。

判定は候補集合が空のときだけ存在確認クエリを走らせる——候補が1件でもあればフィルタが成立した証拠なので、追加の読みが hot path に乗ることはない。まず repository を確認し、成立した場合だけその repository 内の doc path を確認する。誤った repository に対して、別の repository では妥当かもしれない path まで誤りと報告しないためである。プローブ自体が失敗した場合は「観測していない不成立」を主張せず、何も報告しない。短い名前からフルスラッグへの自動解決は意図的に非スコープ——複数リポジトリにマッチする名前の曖昧解決を設計する必要がある。

**scan mode（query 空）.** Vectorize / FTS5 / reranker を経由せず、structured store の recency endpoint から集約する。`since` / `until` と文書 `path_prefix` は store 側へ push down されるので、窓に対象行があれば、その窓がどれだけ古くても、prefix 外に新しい文書が何件あっても返る。`since` 省略時の既定は `until` の 7 日前（`until` も省略時は現在の 7 日前）。`until` だけ指定した問い合わせが「下限が上限より新しい空窓」に潰れないための既定である。

**文書 path prefix.** `path_prefix` は `type: "doc"` と組み合わせた場合だけ有効。repository-relative directory を表し、末尾 `/` が必須で、先頭 `/`、backslash、NUL、空 segment、`.` / `..` segment を含めず、Vectorize が string metadata の先頭64 byteだけを索引する制約に合わせUTF-8で64 byte以内とする。dense / sparse は `doc_path` に同じ半開 lexical range を適用し、scan は range を doc store query へ押し下げ、返った行を `startsWith` でも確認する。fetch mode は `vector_ids` が行を直接名指しするため、従来どおり無視する。

scan mode は候補行がゼロで取得元がすべて完了した場合だけ `repo` の存在を確認する。時間・type・path 等の条件を外し、structured store の全8テーブルを確認し、`search_docs` は使わない。窓外や別 type にだけ存在する repo は `filters_unmatched: []` となる。プローブ失敗や不正な応答では不一致を追加しない。scan mode で `path_prefix` の不一致は検出しない。

scan mode も同じ実体の行を 1 件に畳み、`top_k` を実体数で数える。top-level には `truncated` と `next_cursor` を追加する。`truncated` は、窓が応答に載せた以上の行を持つとき true になる（endpoint が cap 一杯まで返した、merge 後の行が 1 ページで畳む `min(top_k * 5, 100)` 行で切れた、または merge 後の実体数が `top_k` を超えた）。これが「該当なし」と「読み切れていない」を呼び出し側に区別させる: 同じ条件に、`next_cursor` を `cursor` として足し、`null` になるまで遡ればよい（`created_desc` では遡れず、常に `null`）。取得元の 1 つを読めなかった応答は `incomplete: true` と `next_cursor: null` になるので、同じ呼び出しをやり直す。両者を区別できない欠損調査ツールは、存在しない欠損を報告し実在する取り込みを見落とす——#178 の再検証で 1 日に 2 度踏んだ誤りがこれである。

**保存済み本文の取得（`vector_ids`）.** 先行する結果が持つ `vector_id` を渡すと、索引がその行について既に保持している本文を返す。対象は索引済みの全 type——`issue` / `pull_request` / `issue_comment` / `pr_review` / `pr_review_comment` / `release` / `diff` / `doc` / `wiki_doc`。従来は `doc` と `wiki_doc` にしか本文を返す経路が無く、`search` であたりを付けたあと本文を読むには `gh` や grep での一往復が必要だった。本文は D1 から読む。GitHub API を新たに叩かず、subrequest も増えない。

これは tool ではなく mode である。#104 / #105 で 4 tool が `search` 1 本へ統合されており、本文取得の専用 tool は削除された `get_doc_content` を別名で復活させることに等しい。統合時の設計意図が「mode はパラメータ集合で表現する」であったため、本 mode もその作法に乗る。優先順位は `vector_ids` → `query` 空 → hybrid search。fetch mode では metadata filter は適用しない——行はサーバが選ぶのではなく呼び出し側が名指しするからである。

返るのは索引が持つ本文の複製——embedding input であり、取り込み時に 8000 文字で truncate されている——であって、生きているソースそのものではない。inline された文字列自体はどちらであるかを示さないので、形が示す: 応答は `content_source: "index"` と `content_max_chars` を持ち、各行は `content_chars` と `content_truncated` を持つ。このフラグは取り込み時に記録した値ではなく長さから導いているため、本文の自然長がちょうど上限だった行も truncate 済みとして報告される。この向きの誤りは不要な読み直し 1 回で済むが、逆向きの誤りは断片を完全な本文として通してしまう。

id が載るのは search mode の結果だけである——scan mode は structured store を読んでおり、その行は索引キーを持たない。未知・失効した id は `not_found` に載せ、残りの行はそのまま返す。部分成功は利便ではなく契約である。`vector_id` は「その結果集合の中で行に到達するための取っ手」であって永続識別子ではない——採番は既に一度移行している（`src/pipeline/legacy-vector-id.ts`）ため、古い id を再送した呼び出し側にも生きている行は返さなければならない。

`include_content` は別軸であり、既存挙動は変更しない。doc は完全なファイルが必要なので GitHub contents API（および `raw.githubusercontent.com/wiki`）からファイル全体を読み直しており、5 件上限はその API fan-out を抑えるためにある。fetch mode は D1 を読み、上限は呼び出し側が挙げた id の数（1 回あたり最大 50、`top_k` の上限に合わせた）である。同じ「content」でも取得元も上限の根拠も異なる。1 つのフラグに両方を載せることは、1 つの保証で 2 つの挙動を覆うことになる。

非スコープ: 保存されている文字列が embedding input そのものであるため、8000 文字の上限が embedding と保存の双方を兼ねている状態にある。FTS 側に truncate しない本文を持たせるのが根本の形だが、既存行の再 index が必要になる。fetch mode は「既に持っているものを返す」に限定する。

## Authentication

認証は GitHub App + OAuth 2.1 を使う。

Requirements:

- MCP client user を認証する
- installation 済み repository に access する
- GitHub API read に token を使う
- cached Dynamic Client Registration は、登録済み redirect URI 集合が今回の
  OAuth flow で要求する localhost callback URI を全て含む場合だけ再利用し、
  含まない場合は authorization 前に client registration を置き換える
- サインイン時と refresh のたびに、1 つの組織の active なメンバーだけを通す

### Worker の GitHub 読み取り（issue #309）

Worker 自身の GitHub 読み取り（cron poller、push webhook、管理用の修復 endpoint）は、
個人ではなく組織に属する token を使う。個人アカウントが使えなくなっても索引を止めない
ためである。

| 項目 | 要求 |
|---|---|
| token | 組織所有の GitHub App のインストールトークン。Worker が App の JWT（RS256、WebCrypto）に署名し、`POST /app/installations/{id}/access_tokens` で交換する |
| 設定 | `GITHUB_APP_ID` と `GITHUB_APP_INSTALLATION_ID` は `[vars]`（秘密ではない）。`GITHUB_APP_PRIVATE_KEY` は Worker secret。GitHub が発行する PKCS#1 の PEM を変換せずに使え、PKCS#8 も使える |
| 鍵が未登録 | 本 issue 以前と同じく `GITHUB_TOKEN` で読む |
| 鍵が登録済みで token を取得できない | エラーをログに出し、その読み取りは失敗する。`GITHUB_TOKEN` へは切り替えない。空や読めない鍵、ID の欠落も取得できない扱い。cron は失敗した 1 回の request で、どの repository にも進まず終わる。wiki cron は GitHub API を読まないので影響を受けない。push webhook と管理呼び出しは、GitHub のエラーのときと同じく読み取り単位で失敗する |
| cache | isolate のメモリだけに置き、失効の 5 分前まで使い回す（token の寿命は 1 時間）。KV、D1、Durable Object、ログ、応答には書かない |
| subrequest | 成功する token request は 1 invocation あたり最大 1 回で、run 予算に数える。失敗した request は、本来の読み取りの代わりに数える |
| 対象外 | MCP tool の GitHub 読み取りは、サインインした利用者の OAuth token のまま。管理 endpoint の認証は `GITHUB_TOKEN` ヘッダの完全一致のままで、専用の secret は作らない（issue #286） |

GitHub はこれらの一覧に `Vary: Authorization` を返し、同じ一覧でも token の有無で ETag が
変わった（2026-11-30 に観測。インストールトークン同士の比較はしていない）。このため token が
更新されると、保存した ETag が一致しなくなることがある。その場合は 304 で済むところが通常の
応答になる。予算はもともと通常の応答を前提に数えており、retry の規則も 304 に依存しない。

### Bridge OAuth recovery（issue #250）

ローカル bridge は credential を取得するたびに共有 token ファイルを読み、別の
bridge process が保存した更新も取り込む。401 または refresh 失敗で無効と判明した
token を、その process がメモリや disk からそのまま再採用してはならない。
有効な既存 credential は引き続き利用する。同時呼び出しは一つの authorization
attempt を共有し、pending の呼び出しは速やかに戻る。後続の呼び出しは完了・失敗・
5 分の timeout を観測でき、未処理 Promise rejection を発生させない。
callback page の成功表示は token 交換と保存の成功後に出す。error と log は
token・code・state・verifier・authorization URL を含めない。
MCP protocol と検索の意味は変更しない。
新しい token record は発行時の client ID を保持し、別 process が共有 client
registration を置き換えてもその ID で refresh する。旧 record は共有 registration
を fallback として使う。token と registration は完成したファイルを atomic に置換する。

### Client ID Metadata Documents（issue #299）

Worker は URL 形式の `client_id` を Client ID Metadata Document（CIMD、
draft-ietf-oauth-client-id-metadata-document-02、MCP 2026-07-28 client-registration）
として受け付ける。`@cloudflare/workers-oauth-provider` の
`clientIdMetadataDocumentEnabled` を使い、`client_id_metadata_document_supported: true`
を広告する。Dynamic Client Registration は残す。`registration_endpoint`、
`/oauth/register`、登録済み client の解決とその grant は変わらない。DCR の撤去は範囲外。

ライブラリは `global_fetch_strictly_public` compatibility flag を要求し、これが無いと
CIMD を広告も受け付けもしない。この flag は Worker のすべての global `fetch()` に効く。
Worker 自身の zone への要求は、origin へ直行せず Cloudflare の front door を通る。
それ以外の外向き host はすべて GitHub のもの（`api.github.com`、`github.com`、
`raw.githubusercontent.com`）で、`src/` に新しい host が現れるとテストが落ちる。

URL 形式の `client_id` に対する担当の分担:

| 確認 | 担当 |
|---|---|
| https で root 以外の path を持つこと、取得、5 KiB 上限（宣言値と実際の読み取り量）、`client_id` と URL の一致、`redirect_uris` が空でないこと、redirect URI の検証、`token_endpoint_auth_method` を `none` / `private_key_jwt` に限定、文書内の URL を取得しないこと | ライブラリ |
| 応答ヘッダーまでの 10 秒 timeout | ライブラリ |
| 本文を含む取得全体の上限 15 秒 | Worker（`withClientMetadataDeadline`）。authorize、callback、token |
| authorize、callback、token を合わせて `CF-Connecting-IP` ごとに 1 分 10 回。超えると `429` と `Retry-After: 60`（`src/rate-limit.ts`）。Worker 自身の文書、登録済み `client_id`、形式で拒否した URL は数えない | Worker（`clientMetadataGate`） |
| userinfo、fragment、dot segment（`%2e` を含む）、空白、制御文字、バックスラッシュを含まないこと。2048 文字以下。既定 port のみ。host は DNS 名で、IP literal、単一ラベル、特殊用途名ではないこと。満たさなければ取得しない。callback でも、完了処理が文書をもう一度取得する前に適用する | Worker（`isFetchableClientIdUrl`） |
| `client_name` があること、`token_endpoint_auth_method` が `none`、`authorization_code` と `code` を宣言していること | authorize で Worker（`isUsableMetadataClient`） |
| 失敗は理由によらず authorize と callback で `400 invalid_client`、token で `401 invalid_client`、説明文は一律。URL が失敗した理由を返さない | Worker |
| 同じ文書 URL への後からのログインで既存 grant を取り消さない。全インストールが同じ URL を共有するため（`revokeExistingGrants: false`）。登録済み client は既定のまま | Worker |

この上限は isolate ごとで、Workers インスタンス全体では一貫しない。多数の IP や isolate に分散した要求は通るので、全体の上限には Cloudflare の Rate Limiting rule が要る。数えるのは呼び出しで取得回数ではなく（authorize 1 回で 2 回取得しうる）、`cf.cacheEverything` の命中も区別できない。negative cache は入れない。draft §5.2 がエラーと不正な文書の cache を禁じており、URL を選ぶ側は path を変えるだけで外せるので抑止にもならない。

ライブラリの取得に残る差分。いずれも置き換えない限り塞げない:

- redirect を追い（`fetch` の既定）、2xx を成功として扱う。draft §5 は追跡の禁止と 200 のみを定める。文書が元の URL を名乗る必要は残る。
- 特殊用途アドレスでないことの確認が無い（draft §8.6）。flag と、背後に private network が無いことに依存する。特殊用途アドレスへ解決される DNS 名を、このコードは拒否しない。
- cache は `cf.cacheEverything` で、有効な文書に限らない（draft §5.2 はエラーと不正な文書の cache を禁じる）。修正した文書の反映が cache の寿命まで遅れることがある。
- Content-Type を確認しない。文書の `client_secret` は拒否せず無視する。`grant_types` は token endpoint で強制しない。
- loopback の redirect URI は任意の port で一致する（RFC 8252 §7.3、`localhost` にも適用）。draft §4.2 の完全一致より緩い。

ブリッジ用の文書は Worker 自身が `GET /oauth/client-metadata.json` で配信し、`client_id` は
`<issuer の origin>/oauth/client-metadata.json` になる。リポジトリや GitHub Pages に置く案と
比べて、外部の設定も、ログインと refresh の経路に入る外部 host も要らず、文書が Worker と同じ版で
更新され、self-host の Worker でも動く。ライブラリにローカル解決の hook が無いので、Worker は
front door 経由で自分の URL を取得する。回数は authorize 側の解決ごとと token 要求ごとに 1 回。

`redirect_uris` は `["http://127.0.0.1/callback"]` とする。ブリッジの listener は `127.0.0.1` の
ephemeral port で待つので静的な文書には列挙できず、`localhost` 形式は送らないので宣言しない。
これは RFC 8252 の port の扱いに依存し、draft §4.2 を文字どおり適用する認可サーバーでは通らない。
ブリッジがこの文書を使う相手は、それを配信している Worker だけである。

ブリッジの client の選び方:

1. メタデータが `client_id_metadata_document_supported: true` を示し、`issuer` が https なら、
   browser を開く前にその認可要求を `redirect: "manual"` で 1 回送る。browser flow では拒否を
   観測できないため。302 なら文書を使う。
2. それ以外、または他の応答やエラーなら、DCR と `oauth-client.json` に戻る。
3. token record は発行時の `client_id` を保存し、refresh はそれを送る。登録済み record は登録済み
   client のまま refresh し、`client_id` の無い record は `oauth-client.json` を使う。文書を使っても
   このファイルは書き換えない。

refresh 中に文書の取得に失敗すると `invalid_client` が返り、ブリッジは他の refresh 失敗と同じく
新しい browser flow に進む。そこで手順 1 がもう一度走る。


### 同意画面と署名付き state（issue #302）

redirect URI は誰でも登録でき（DCR）、文書に書ける（CIMD）。GitHub App を認可済みの利用者は、
GitHub が何も表示せずに callback へ戻す。このため変更前は、`/oauth/authorize` の URL を開くだけで、
登録された任意の redirect URI に認可 code が渡った（2026-11-29 に本番で再現。issue を参照）。
修正では、要求と GitHub の間にこの Worker のページを置き、`state` をそれを見たブラウザーに束縛する。

流れ:

1. `GET /oauth/authorize` はこれまでどおり要求を検証する。ライブラリの解析と、URL 形式の
   `client_id` には上の表の確認。client が無い、または登録済み client の redirect URI が未知か
   未指定なら `400 invalid_request`。有効な要求には `GET /oauth/consent?request=<token>` への
   `302` を返し、GitHub へは送らない。
2. `GET /oauth/consent` は、client 名（client の申告で未確認と明示）、URL 形式の client なら
   `client_id` の host、redirect URI の host とその下に URI 全体を表示する。loopback の
   redirect（`localhost`、`*.localhost`、`127.0.0.0/8`、`[::1]`）には、認可がこのコンピューター上の
   プログラムに渡るという警告を付ける（MCP 2026-07-28 security considerations の Localhost
   Redirect URI Risks、draft §8.5）。web の redirect には host を名指しする警告を、http(s) 以外の
   scheme には scheme を示す。
3. `POST /oauth/consent` は `decision=approve` のときだけブラウザーを GitHub へ送る。それ以外は
   client の redirect URI へ `error=access_denied` と client の `state` を付けて戻し（RFC 6749
   §4.1.2.1）、code は出さない。
4. `GET /oauth/callback` は、手順 3 で同じブラウザー向けに署名した `state` だけを受け付ける。
   それ以外は GitHub の code を使う前に `400 Invalid state parameter` で拒否する。

token と束縛:

| 項目 | 値 |
|---|---|
| 形式 | `v1.<base64url の JSON payload>.<"v1.<payload>" の HMAC-SHA256 を base64url>` |
| 鍵 | `GITHUB_CLIENT_SECRET` から HKDF-SHA256、info は `github-rag-mcp oauth state v1`。新しい secret は要らない。GitHub の client secret を入れ替えると、進行中の flow だけが無効になる |
| payload | 種別（ページの token は `consent`、GitHub の `state` は `github`。互いの代わりには通らない）、ブラウザー cookie の SHA-256、各手順から 10 分の期限、解析済みの認可要求、同意 token には表示用の client 名 |
| ブラウザー cookie | `__Host-github-rag-mcp-oauth`、32 バイトの乱数、`Secure; HttpOnly; SameSite=Lax; Path=/`、`Max-Age=3600`、手順ごとに再設定。既存の値は使い回すので、同じブラウザーで並行する flow はどれも完了する。`Lax` なのは、GitHub が callback へ cross-site の top-level GET で戻すため |
| サーバー側の状態 | 無い。完了で grant を作るまで何も書かない |

同意画面は `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline';
frame-ancestors 'none'; base-uri 'none'`、`X-Frame-Options: DENY`、`Cache-Control: no-store`、
`Referrer-Policy: no-referrer` を付けて返す。手順 1 と 3 の redirect にも後ろの 2 つを付ける。
cross-site の form 送信には `SameSite=Lax` の cookie が付かないので束縛で落ち、clickjacking には
埋め込みの拒否で備える。`form-action` は付けない。ブラウザーは送信後の redirect にも適用し、その
行き先は GitHub か client の redirect URI だからである。

範囲外:

- 攻撃者の host を示したページで利用者が承認すれば、code はそこへ渡る。防御はこのページであり、
  client 名は client が選ぶものなので、そう明示している。
- 承認は認可のたびに求める。以前の承認は覚えない。
- デプロイをまたいで進行中の flow は旧来の署名なし `state` を持つので、callback で一度拒否される。
  もう一度サインインすれば通る。既存の grant、token、登録済み client には影響しない。
- callback は引き続き上の表の CIMD gate を通す。完了処理が文書をもう一度取得し、その取得も数えるため。

authorize は受け付けた要求に引き続き `302` を返すので、ブリッジの事前確認（上の client の選び方の
手順 1）はこれまでどおり受理を読み取り、公開済みのブリッジも文書を選び続ける。事前確認は redirect を
追わず、cookie は受け取って捨てる。同意画面のキャンセルは `error=access_denied` としてブリッジに届き、
ブリッジは認可の失敗として報告する。

### 組織メンバーに限ったサインイン（issue #320）

サインインできるのは、1 つの GitHub 組織の active なメンバーだけ。判定はメンバーかどうかで行い、
アカウント名の一覧は持たない。

| 項目 | 要求 |
|---|---|
| 組織 | `[vars]` の `LOGIN_ORG`。未設定または空なら `Liplus-Project` |
| 問い合わせ | `GET /orgs/{org}/memberships/{login}`。利用者の token ではなく、上の表の Worker の GitHub 読み取り token で問う。`state: "active"` で、かつサインインした利用者の数値 ID と一致するときだけ通す。インストールトークンなら App に組織権限 Members: read が要る。`GITHUB_TOKEN` なら、その持ち主が組織メンバーで、token が組織メンバーシップを読めること |
| サインイン | `/oauth/callback` で GitHub の利用者を読んだ後、grant を作る前に問う。拒否は code を付けずに client の redirect URI へ戻す。非メンバーと招待中は `error=access_denied`、確認できないときは `error=temporarily_unavailable`、どちらも client の `state` を付ける。取得した GitHub token は保存しない |
| refresh | `refresh_token` grant のたびに、grant を変更する前に問う。非メンバーは `400 invalid_grant`、確認できないときは `503 server_error`。どちらも refresh token を回転させないので、メンバーに戻れば同じ token で refresh できる。この変更より前に発行した grant も次の refresh から判定する。その access token は 1 時間の寿命内に切れる |
| fail closed | `404`、`state: "pending"`、別の利用者 ID、GitHub が受け付けない login は非メンバーとして拒否する。それ以外の status、通信エラー、読めない本文、読み取り credential なし、インストールトークン取得不可、組織名として不正な `LOGIN_ORG` は確認できないとして拒否し、原因をログに出す |
| 対象外 | 発行済みの access token での MCP 呼び出しは、次の refresh まで再判定しない。login を変更した利用者は、もう一度サインインするまで拒否される |

## Storage Rules

### Canonical memory surfaces

canonical project memory は引き続き GitHub artifact 側にある。

- issue body と label
- pull request と review state
- repository docs
- releases
- commit history（diff）

retrieval system はそれらを index する。source of truth を置き換えない。

### Update behavior

- webhook update はできるだけ早く反映する
- cron は drift を解消する
- embedding failure は次回 retry 可能でなければならない
- delete された issue / PR / release / doc は semantic index（Vectorize）・sparse index（D1 FTS5）・structured store から削除する
- commit diff は append-only なので delete 経路対象外

## Current Deployment Assumptions

- TypeScript codebase
- Cloudflare Workers runtime
- Vectorize for dense semantic search（hybrid retrieval の dense 側）
- Cloudflare D1 for FTS5 BM25 sparse search（hybrid retrieval の sparse 側、migration 経由でスキーマ管理）
- Workers AI for embedding generation
- Durable Object / SQLite for structured state
- `POLL_REPOS` により 1 deployment で複数 repository を追跡できる

## Operational Constraints

### Worker invocation pressure

1 invocation あたりの Workers AI 呼び出しには制限があるため、embedding work は保守的に batch する必要がある。

### Cron CPU pressure

大きな initial sync は CPU limit を超えうるため、pagination と resumable watermark が必要である。

### Durable Object resets

deployment により Durable Object state が reset されることがあるため、webhook と cron の両経路から GitHub を再読して回復できる必要がある。

### Free-tier hard stop（D1 / Vectorize / Workers AI）

Workers AI Free（10,000 Neurons/day）、D1 Free、Vectorize Free はいずれも daily / monthly limit 超過で `operations will fail with an error` の hard stop 規約。overage billing は Paid plan 契約時のみ発生する。AI Search（managed）採用しないため AI Search 固有の hard stop 不確実性はスコープ外。

### Retry safety

embedding が失敗した record は incomplete と分かる形で残し、次回 run で retry できるようにする。

## Future Scope

Issue #275 の既定変更を伴わない固定capture比較は [Offline Abstention Replay](4-abstention-replay.ja.md) に入力契約・指標・残るreader評価を定義する。

- ranking と filtering の改善
- multi-agent handoff retrieval の改善
- cross-repository state recovery の改善

## 検索 feedback memory（Issue #259）

検索履歴、selected/validated/used、半減期3600秒の retrieved/usage activation、confirmed-only の実 path 強化と receipt 指定取消しを同じ PR で実装する。認証済み GitHub principal ごとに共有・分離する。成功検索は trace を原子的に保存し、保存失敗や部分取得は trace を発行せず feedback 不可とする。検索は既定で履歴を書き、keyword の順位は維持する。use_memory は graph の同 hop 内だけに影響し、2 hop の実 edge を保存する。

新 API は `memory_history`、`record_source_use`、`record_outcome`。設定値、上限、ID/version、batch/idempotency、ledger、error、0008先行移行、既存行 backfill と artifact の契約は [2-feedback-memory.ja.md](2-feedback-memory.ja.md) に定義する。会話/本文/credential の複製は行わず、品質向上の主張は別評価を必要とする。

Issue #263: canonical identity の失敗は資料単位で除外し、正常資料は既存の原子的保存に渡す。検索結果と順序は維持し、部分記録の状態・除外件数・理由を応答と保存 settings に残す。全資料未解決は正常な0件検索と区別する。未解決資料に source_id を発行せず、feedback を不可とする。経路の起点・中間・終点を確認できない graph path は強化対象から除外する。保存失敗と実際の部分取得は引き続き trace を発行しない。

Issue #263 の調査で再現した issue_comment.deleted の部分削除: Vectorize とFTSの両方が削除成功するまでDO canonicalを保持し、片側失敗とDO削除失敗は503を返す。自動再試行は追加しない。対象の残存1件との因果は未確認であり、[調査記録](3-unresolved-source-investigation.ja.md) に事実と仮説を分けて保存する。本番DB変更・一括補修・版番号更新・releaseはこの修正に含めない。

#259 の版契約: live inline doc/wiki は返した本文の SHA-256 を version とし、index snapshot と provenance を分ける。同じ索引 timestamp でも live 本文更新は別 source_id にする。本文を memory に複製しない。

## Wiki の鏡

`docs/` 直下の `*.md` は GitHub Wiki へ同じ名前でそのまま写され、wiki は `docs/` の鏡になる。`docs/requirements/` の文書は、`docs/wiki/pages.tsv` に書いた名前（`requirements-<ファイル名>`）で写される。wiki のサイドバーの上側は `docs/wiki/_Sidebar-head.md` から写し、既存 Feedback Memory EN/JA ページと入れ子のすべてのページを参照して、release 後の Wiki navigation に含める。入れ子の文書から出るリンクと入れ子の文書へ向かうリンクは、wiki からも辿れるよう `https://github.com/Liplus-Project/github-rag-mcp/blob/main/...` の絶対 URL で書く。入れ子の文書を足す・名前を変える・消すときは、同じ PR で `pages.tsv` と `_Sidebar-head.md` を合わせる。

## リリース metadata の一致と公開（Issue #261、#336）

bridge package、lock root、MCP Bundle manifest、MCP registry の npm version は、リリース前の PR で一緒に commit し、どのコミットでも一致していなければならない。CI は pack の前にその一致を確かめ、release tag は commit した版と一致しなければならない。公開のときに版を書き込まず、作り直さない。リリースが配り npm が受け取るのは、候補コミットの CI が作り、受入テストで SHA-256 を照らした MCP Bundle と npm tarball である。依存版、schema、runtime 条件、Worker の挙動を保持する。対象 field と command は [版数と公開成果物](installation.ja.md#versioning-and-published-artifacts) に、CI の artifact、受入の記録のキー、公開のワークフローは [release-packaging](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/release-packaging.ja.md) に定義する。npm 公開は `cd.yml` から、対応する固定版 npm CLI により Trusted Publishing（OIDC）を使い、npm token 公開経路を持たない。[npm 公開認証](installation.ja.md#npm-publishing-authentication) に publisher identity と検証境界を定義する。

### Offline document-tail comparison (#279)

固定公開文書の後半発見を検討する opt-in sparse-only 実験は [Document Tail Replay](5-document-tail-replay.ja.md) の契約に従う。prefix8000 / fullbody / nonoverlap8000 の比較、入力・source hash、named target と exact literal source の別採点、静的rerank予算、節長分布を記録する。既定の検索・embedding・reranker・live索引は変更しない。


### Doc/wiki 独立全文 sparse source

#284 は既定 off の保存・operator 基盤を追加する。[全文 sparse source 契約](6-full-sparse-sources.ja.md)に従い prefix corpus、既定検索、graph、vector 数を維持する。matched 検索は #281 の別作業。

sparse operator の 2 経路は既存 Worker secret と `GITHUB_TOKEN` ヘッダの完全一致で認証し、secret が未設定・空なら401。専用 token と Authorization bearer は受け入れない。GitHub source 取得は Worker の GitHub 読み取り token を使う（issue #309）。既定 off の更新を含め、prefix revision CAS により版修復と owner 保存を同一 D1 batch に結ぶ。
# 明示的な文書一致コンテキスト (#281)

legacy code/trigram prefix 証拠は、未準備と準備済み owner の両方に共通 scope を LIMIT 前に適用して保持する。独立した全文 code storage/index は追加しない。code strict arm を他 arm と同じ順位定数で統合し、一資料一票を維持する。全文 nat の位置がない code-only prefix 候補は `code_only_prefix` 理由で原文抜粋をせず既存本文を返す。coverage は先行 SELECT の観測値であり、後続候補 batch と同一 snapshot を保証しない。

coverage の total=0 は metadata scope に対象なし。full=total による status=complete でも全 repo の準備完了を意味しない。total>0 で候補0件なら対象資料はあるが検索語に一致しない状態であり、両者は件数から区別する。

`doc_context: matched` は非空 query と doc/wiki_doc に限定する。省略および prefix は従来契約を維持する。検索は search_docs の共通 scope 内で、有効な full owner の全文 FTS と、それ以外の prefix FTS を LIMIT 前に分割する。strict を relaxed より先にし、各母集団内の順位を同じ RRF 定数で合成する。同一 vector は一票だけとする。coverage は語との一致前の対象全体を数え、未準備の後半は検索できない。全文読取り失敗時には unavailable を明示し、準備済みを除外しない従来 prefix 候補へ戻る。

抜粋は postfilter と base 本文供給、非空判定後の最大50件に限定する。狭い snippet/版/bytes を先に読み、keyword 順位と vector_id 順で raw 合計1MiB、資料 raw256KiB/segmented512KiB/owner1MiB を割り当てる。raw は最大5件ずつ取得し、位置 map は1件ずつ検証する。原文 path+2改行+body の連続1400 UTF16 units 以下を、版・hash・保存 segmentation 完全一致・一意 fragment・surrogate 境界検証後にモデルと matched_context の両方へ渡す。不成立は資料を残して prefix と理由を返す。indexed 抜粋と live include_content は別欄とする。予算は工学的初期値であり Cloud CPU/heap 限界の証明ではない。取り込みフラグ、保存/backfill、graph と frozen corpus は変更しない。
