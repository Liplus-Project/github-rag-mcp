# 定期取り込み（cron）

## 目的

webhook の取りこぼし、新しく追加した repository の履歴、一時的な障害の後でも、索引が GitHub の状態へ収束するようにする。取り込みが Cloudflare Workers の呼び出しあたりの上限に当たって止まらず、取りこぼしも作らないようにする。

## 要求

- **R-1 実行の割り当て** — 毎時 4 つの cron で面を分けて実行する。`0 * * * *` は issue / PR・release・文書、`15 * * * *` はコメント、`30 * * * *` は commit diff、`45 * * * *` は Wiki（[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)）。どの cron も `POLL_REPOS` の全 repository を対象にする。知らない cron 式では何もせず、ログに残す。
- **R-2 run 予算** — 1 回の呼び出しは予算を 1 つ持ち、歩く全 repository・全面で共有する。上限は、外向き request（GitHub・Workers AI・App トークン取得。redirect は 1 回ごとに数える）50、内部呼び出し（Durable Object・Vectorize・D1）1,000、D1 query 50（`batch()` は 1）。仕事の単位（issue・release・文書・コメント・commit・Wiki ページ・削除の各 1 件）は、最悪の費用が残り（小さな予備を除く）に収まるときだけ始める。プラットフォームに request を拒否されたら、その run ではそれ以上何も始めない。
- **R-3 先送りは状態を進めない** — 予算で先送りした仕事は watermark・ETag・cursor を進めない。予算に収まらない repository には呼び出し自体を行わず、状態も書かない。
- **R-4 順序の交代** — どの cron も `POLL_REPOS` を、1 時間ごとに開始位置を 1 つずらして歩く。N 個の repository はそれぞれ N 時間に 1 度先頭になる。ずらし幅は cron の予定時刻から決め、何も保存しない。
- **R-5 ETag の据え置き** — 条件付き request を使う 3 面（issue / PR 一覧、release 一覧、文書の repository tree）は、その run で索引に載らなかった項目が 1 件でもあれば、受け取った ETag を保存しない。理由（件数上限・run 予算・埋め込み失敗・削除の残り）は問わない。`lastPolledAt` は進める。
- **R-6 issue / PR** — `(lastPolledAt, 開始時刻]` を `updated_at` の古い順に読み、1 run で最大 200 件を取得し、最大 50 件を埋め込む。watermark は、その run で索引に載らなかった最も古い項目（埋め込み上限・run 予算で見送ったもの、埋め込みに失敗したもの）を追い越さず、その項目の 1 秒手前に置く。開始時の watermark より戻さない。
- **R-7 release** — release 一覧全体を 1 回の条件付き request で読み、1 repository・1 run あたり最大 10 件を書き込む。内容の変わっていない release はこの 10 件に数えない。見送った release と埋め込みに失敗した release は、次の run で再び処理される。
- **R-8 コメント** — その repository の親 issue / PR を更新が新しい順に読み、コメントを取り込む。1 repository・1 run あたりの親の取得数と埋め込み数に上限を持つ。各 run は前の run が保存したカーソルから続け、カーソルは取得をすべて終えた親だけを越える。一覧を読み終えたら、次の run は最も新しい親から読み直す。カーソルは一覧の中の位置なので、カーソルがすでに越えた親が削除されると、別の親 1 件の読み取りが次の周へ遅れることがある。
- **R-9 commit diff** — 2 つの段で取り込む。前進段は `(lastPolledAt, 開始時刻]` の commit を古い側から取り込み、遡行段は未処理の最古の日時より前の履歴を順に遡る。遡行段は watermark の位置の commit を記録して再び取り込まず、履歴を読み尽くしたら以後は一覧を取得しない。各段は 1 repository・1 run あたり commit 5 件と、file 数の上限（内部呼び出し上限の 90% を repository 数 × 2 で割り、file に依らない分の 20 を引いて、1 file 3 呼び出しで換算した値。最低 5）を持つ。
- **R-10 diff の分割と watermark** — file 数の上限を超える commit は、先頭側から file を索引して次の run に残りを回す。次の run は索引済みの path を構造化ストアから読み戻して続きから索引する。読み戻しは commit の file が残りの上限を超えるときだけ行い、読み戻しの失敗は commit の失敗として扱う。両段とも、取り込みが完了していない commit（取得・埋め込みの失敗、file が残っている、上限で持ち越した）を watermark が追い越さない。commit 一覧の取得に失敗した run は watermark を動かさない。前進段で 1 ページ（100 件）が満杯なら、窓の終わりを半分に縮めて最大 8 回まで列挙し直し、それでも収まらなければ watermark を保持してログに出す。
- **R-11 文書** — `.md` 文書は repository tree を条件付き request で読み、blob SHA が変わった文書を索引し直す。1 repository・1 run あたり最大 10 件。パスに `#`・`?`・`%`・空白を含む文書も、パスの各部分を符号化した URL で読む。
- **R-12 文書の削除** — tree に無くなった文書は Vectorize・D1 FTS5・構造化ストアの 3 面をそれぞれ独立に消し、構造化ストアの記録は他の 2 面が消えたときだけ消す。削除は 1 repository・1 run あたり最大 5 件で、残りは後の run で消す。
- **R-13 件数上限と埋め込み上限の関係** — release と文書の 1 run あたりの件数上限は、issue / PR の埋め込み上限 50 を超えない。

## 適用範囲

- `POLL_REPOS` に repository を並べ、Worker の GitHub 読み取り用 credential（[Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md)）を設定したデプロイ。
- 予算の外向き 50 と内部 1,000 は Workers Free の値。D1 query の 50 は自前の上限で、Cloudflare の文書の Free の値（2026-12-29 の時点で 1,000）より低い。プランを変えたときは上限の定数を変える。
- 恒久的に失敗し続ける項目は watermark を止める。止まった位置はログに出し、索引の修復（[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md)）で越える。

## 合格条件

- **R-1** — 4 つの cron 式がそれぞれ対応する面だけを処理する。知らない式では何も書かれない。
- **R-2** — 各上限から予備を引いた所まで仕事が始まり、それを超える仕事は始まらない。拒否を受けた後は何も始まらない。通常の通信エラーは数えた上で以後の仕事を止めない。redirect は 2 request と数え、キャッシュ済みの App トークンは数えない。
  - 失敗時: 予算を使い切った run でも、どの repository にも失敗が記録されない（後述の R-3 で先送りになる）。
- **R-3** — 到達しなかった repository に状態が書かれない。先送りされた issue・release・文書・diff の状態は進まない。
- **R-4** — 1 run に 1 repository 分の仕事しか入らない状況でも、1 巡のうちに全 repository に到達する。
- **R-5** — 項目が残った run の後、次の run の条件付き request は 304 にならず、残った項目を処理する。すべて載った run の後は新しい ETag が保存され、変化がなければ 304 で処理なしに終わる。
- **R-6** — 埋め込み上限を超える件数の更新が、複数 run にわたって 1 件も飛ばされずに載る。埋め込みに失敗した項目はその手前に watermark が留まり、次の run の窓に入る。
- **R-7** — 埋め込みに失敗した release と件数上限で見送った release が次の run で処理される。変わっていない 10 件の後ろの release が同じ run で処理される。
- **R-8** — 1 run の取得上限を超える数の親が、2 run のうちにすべて読まれる。親の削除で遅れた親は、次の周で読まれる。
- **R-9** — 1 run の commit 上限を超える数の commit が、複数 run にわたって飛ばされずに載る。repository を増やすと段あたりの file 上限が縮み、0 にはならない。遡行段は前進段の残りではなく自分の上限を持つ。ルート commit で終わる履歴に 2 run 動かしても、その commit の詳細の取得は 1 回である。
- **R-10** — 1 file 数上限を超える commit が複数 run で完了し、途中の run では watermark がその commit の手前に留まる。最後の run は残りを報告しない。読み戻しに失敗した commit は未完了として扱われる。
- **R-11** — tree の blob SHA が変わった文書だけが索引し直され、埋め込みに失敗した文書は次の run で再び検出される。`#`・`?`・`%`・空白を含むパスの文書も、その文書の本文が読まれる。
- **R-12** — tree から消えた文書だけが 3 面から消える。Vectorize の削除に失敗しても FTS5 行は消え、他の面が残っているときは記録が残り、次の run が消し切る。削除が 5 件を超えるときは後の run で残りが消える。
- **R-13** — 件数上限の定数を 50 を超えて引き上げると CI が失敗する。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/poller.test.ts` 「reads the list the cron dispatch walks」（`POLL_REPOS` の読み取り）。cron 式ごとの振り分けは `src/run-budget.test.ts` 「processes only its own surfaces on %s: %s」（`%s` は cron 式と面の名前）、「requests and writes nothing on the unknown expression '%s', and logs it」（GitHub App のトークンも取得しない）、「logs only the unknown expression when %s」（`%s` は `POLL_REPOS` が空、または認証情報が無い場合）、「is scheduled on exactly the four expressions it handles」。
- **R-2** — `src/run-budget.test.ts` 「admits work up to the limit minus the reserve, on each class」、「admits nothing once the platform has rejected a request」、「keeps admitting after an ordinary network error, which still counts」、「counts a redirected response as two requests」、「counts the App token request, and not a cached token」、「counts bindings by class, and a D1 batch as one query」、「uses most of the outbound limit when there is work for it」。`src/run-budget.workers.test.ts` 「passes D1 queries and batches through, counting each once」、「passes Durable Object requests through, counting each once」。
- **R-3** — `src/run-budget.test.ts` 「writes no state for a repo it did not reach」、「pins the issue watermark before the first deferred issue and holds the ETag」、「holds the releases and docs ETag when the run budget cut them short」、「holds the diff watermark on the commit the run budget split」。
- **R-4** — `src/run-budget.test.ts` 「reaches every repo within one rotation although each run has work for one only」。`src/poller-wiki.test.ts` 「rotates the run order by tick without changing the list」。
- **R-5** — `src/poller.test.ts` 「withholds the ETag while work is left behind, so the retry is not answered 304」、「advances to the poll start time and stores the ETag once everything landed」、「returns early on 304 without touching the pipeline」。文書は `src/poller-docs.test.ts` 「holds the prior ETag when a doc failed to embed」ほか（R-11、R-12）。
- **R-6** — `src/poller.test.ts` の nextIssueWatermark 群（「takes the fetch bound when every item was ingested」、「pins just before the first uningested item」、「pins on an initial sync, where there is no watermark yet」、「never regresses below the watermark it started from」、「holds the watermark when the boundary item carries no usable timestamp」）、「keeps items the embedding budget deferred inside the next run's window」、「pins the watermark before an item whose embed failed」、「drains a backlog larger than the budget across runs without skipping」。
- **R-7** — `src/poller.test.ts` 「holds the prior ETag when a release failed to embed」、「reprocesses the failed release on the next run, which is what the hold buys」、「stores the fresh ETag when every release landed」、「still holds the ETag when the upsert cap deferred releases」、「processes the release behind ten unchanged ones in the same run」。
- **R-8** — `src/poller.test.ts` 「reaches every parent over two runs when they need more than one run's fetches」、「starts the next lap from the newest parent once the list is read through」、「reads the parent a deletion postponed on the next lap」。
- **R-9** — `src/poller.test.ts` 「drains a burst larger than the per-run cap across runs without skipping」、diffFileBudgetPerPhase 群（「shares the internal limit out over every phase」、「charges a file no less than the batch axis costs it」、「shrinks the per-phase budget as repos are appended」、「never returns a budget of zero, however long the repo list」）、「gives the backfill phase its own budget rather than the forward phase's leftovers」、「fetches the root commit's detail once over two runs」、「skips the commit the watermark sits on instead of ingesting it again」、「does not mark the walk done while a commit on a short page is not ingested」。
- **R-10** — `src/poller.test.ts` 「bounds one commit's files per run and finishes it over successive runs」、「holds the watermark on the run that only partly indexed the commit」、「defers the commits after the one that spent the budget」、「spends no resume query on a commit that fits the budget」、「treats a failed resume query as an unfinished commit」、「keeps a failed commit inside the next run's window」、「treats a non-throwing pipeline failure (embed / Vectorize / D1) as unfinished」、「holds the watermark when the commit list call fails」、nextForwardDiffWatermark 群・nextBackfillDiffWatermark 群、「does not step over a failed commit」。窓を半分に縮める動作は「halves the window on a page of 100 commits, and not on one of 99」、「ingests the narrowed window and moves the watermark to its end, not past it」、「still ingests a window that fits on the eighth halving」、「holds the watermark and logs when eight halvings are not enough」。
- **R-11** — `src/poller-docs.test.ts` 「holds the prior ETag when a doc failed to embed」、「holds the prior ETag when the content fetch threw」、「re-detects the failed doc on the next run, which is what the hold buys」、「advances the ETag when every changed doc embedded cleanly」。URL の符号化は `src/poller-docs.test.ts` 「reads a changed doc whose path has #, ?, % and a space from its encoded URL」。
- **R-12** — `src/poller-docs.test.ts` 「reaps only the doc absent from the tree, on all three surfaces」、「keeps tearing down the FTS5 row when Vectorize fails」、「keeps the store record when another surface failed to delete」、「retries a half-deleted doc on the next run until every surface is gone」、「retries a doc on the next run when the store answers its DELETE with 500」、「leaves the reap alone when nothing was deleted」、「caps deletions per run and drains the rest on later runs」、「holds the tree ETag back while deletions are outstanding」、「advances the tree ETag when the reap finished inside its budget」。
- **R-13** — `src/poller.test.ts` 「keeps both fan-out caps below the embedding budget」。

## 実現

- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — cron 式ごとの振り分け、各面の取り込み、watermark と ETag の扱い、順序の交代
- [src/run-budget.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/run-budget.ts) — run 予算と上限値
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — watermark と記録の保存
- [wrangler.toml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/wrangler.toml) — cron の設定
