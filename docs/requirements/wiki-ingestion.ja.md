# Wiki 取り込み

## 目的

API も webhook も持たない GitHub Wiki のページを索引し、どれほど深い Wiki でも全ページへ必ず到達させ、消えたページは索引から消し、実在するページは消さない。

## 要求

- **R-1 Wiki の検出** — repository ごとに `https://github.com/{repo}.wiki.git/info/refs?service=git-upload-pack` を問い、200 なら Wiki あり、404 なら Wiki なしとして飛ばす。この問い合わせが呼び出し上限の枯渇で失敗したときは「Wiki なし」と読まない。
- **R-2 ページの列挙** — `/{repo}/wiki/_pages` からページの slug を列挙する。`_pages`・`_history`・`_new` などの特殊ページは除き、列挙に現れない `Home` は常に加える。リンクの表示テキストを 2 つ目のファイル名候補として持つ。
- **R-3 本文の取得** — 各ページの本文を `https://raw.githubusercontent.com/wiki/{repo}/{name}.{ext}` から取る。`name` は表示テキスト由来の名前を先に、slug を後に試し、拡張子は `md`、`markdown` の順に試す。一度当たった拡張子は次回から先に使う。
- **R-4 変更の検出** — 本文の SHA-256 を記録し、変わったページだけを埋め込み直す。
- **R-5 全ページへの到達** — 1 repository・1 run あたりの取得は HTTP 試行で数えて最大 20 回とし、最後に試したページの位置を cursor として保存して、次の run はその続きから歩く。列挙の最後に達したら先頭へ戻る。全ページは `ceil(ページ数 / 20)` run 以内に到達する。埋め込みは 1 run 最大 30 件。
- **R-6 先頭ページの扱い** — その pass でまだ 1 ページも試していない間は、候補を予算より優先して最後まで試す。候補がすべて 404 なら失敗として数え、cursor を進める。2 ページ目以降は予算で厳密に打ち切り、打ち切ったページは cursor を進めずに次の pass へ回す。
- **R-7 周回の完了** — 現在の周回がどのページの次から始まったかを保存し、cursor が一周して戻ったときに `wrapped: true` を返して次の周回を始める。`cursor` を明示したときは、その位置から新しい周回を始める。
- **R-8 消えたページの削除** — 現在の列挙に無いページを、構造化ストアと FTS5 の行の両方から候補として集め、Vectorize・D1 FTS5・関係エッジ・構造化ストアの 4 面をそれぞれ独立に消す。構造化ストアの記録は、ほかの 3 面のどれかの削除が失敗したら残し、次の run で再試行する。列挙が読めなかった run では削除を一切しない。
- **R-9 削除前の実在確認** — 候補ごとに、本文の取得先を全拡張子で問い、すべてで 404 を観測したときだけ消す。200・通信エラー・その他の status では消さずに `orphansWithheld` として報告する。削除は 1 repository・1 run 最大 5 件、実在確認は最大 15 件で、見送りは削除枠を使わない。候補リスト全体を、どちらかの枠が尽きるまで歩く。候補数が索引済みページ数の半分に達した run では警告ログだけを出す。
- **R-10 run 全体の予算** — 存在確認・列挙・先頭ページの候補を賄えない repository は始めず、cursor は前の run の位置のままにする（[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-2、R-3）。walk は収まらなくなったページの手前で止める。呼び出し上限の枯渇を検知したら run を終え、試行中のページの cursor を動かさず、削除を省き、残りの repository に触れない。
- **R-11 観測していない失敗** — 候補がすべて 404 を返したページは `failed`、取得が例外になったページは `inconclusive` と別に数える。`inconclusive` でも cursor は進める。
- **R-12 即時の取り込み** — `POST /admin/backfill-wiki?repo=owner/repo[&limit=N][&cursor=SLUG]` は同じ pass を予算 `limit`（1〜40、既定 20）で即時に実行する。cron と cursor を共有する。`cursor=`（空）は列挙の先頭からやり直す。

## 適用範囲

- `POLL_REPOS` の repository のうち Wiki を持つもの。`45 * * * *` の cron と管理 endpoint だけが扱う。
- Wiki の取得には GitHub API を使わないため、GitHub App のトークンを要しない。
- 表示テキスト由来のファイル名で保存されたページが列挙から欠けた場合、そのページの削除前確認は slug に対して 404 を返しうる（残る穴として受け入れる）。

## 合格条件

- **R-1** — 最初の request が `.wiki.git` の問い合わせで、200 ならページの取り込みへ進む。Wiki の無い repository では何も取得せず、索引済みの行も cursor も変えない。枯渇による失敗の後、Wiki ありの repository の状態が消されない。
- **R-2** — `_` で始まる UI リンクに取得を使わず、`Home` が索引される。slug が 1 文字失ったページも表示テキスト由来の名前で索引される。
- **R-3** — 全ページが 2 つ目の候補を要する場合でも、取得回数が予算を超えない。
- **R-4** — 本文が同じページは埋め込みが起きない。
- **R-5** — 予算より多いページを持つ Wiki で、run を重ねると全ページに到達する。保存した cursor の続きから歩き、最後のページより後にいたら先頭へ戻る。
- **R-6** — 予算が先頭ページの候補数より小さいとき、cursor が進む。候補がすべて 404 なら失敗が 1 回記録される。2 ページ目以降は予算を超えない。
- **R-7** — 予算より多いページを持つ Wiki で、pass を重ねると周回が完了し、`done` が返る。周回の完了は保存した開始位置で決まり、開始位置の手前まで届かない pass は `wrapped: false` を返す。明示した cursor で新しい周回が始まる。
- **R-8** — ストアに無く索引だけに残ったページも消える。Vectorize の削除が例外になっても D1 の行は消える。列挙が読めなかった run では何も消えない。
- **R-9** — 短い列挙から落ちた実在ページは消えず、同じ run で本当に消えたページは消える。見送りが並んでも、その後ろの消えたページに到達する。実在確認の結果が決まらないときは消えない。候補がちょうど半数の run で警告が出て、半数未満では出ない。どちらでも削除は同じように進む。
- **R-10** — 6 repository の本番相当の run で、どの repository にも失敗が記録されない。賄えない repository は先送りされ、後の run で先頭になる。枯渇の報告で run 全体が止まり、試行中のページで cursor が留まる。
- **R-11** — 枯渇で取得できなかったページは `inconclusive` で、`failed` に数えない。すべて 404 を観測したページは `failed` に数える。
- **R-12** — `limit` の既定は 20 で、1 と 40 はその回数で止まる。範囲外と整数でない値は、何も取得せずに 400。続きから歩く cursor は cron と互いに引き継がれ、`cursor` を指定するとその次から、空なら先頭から歩く。呼び出しを重ねると全ページが索引され、`done` が `true` になる。埋め込みの起きる pass は、run 全体の予算（R-10）で `limit` より手前で止まることがある。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/poller-wiki.test.ts` 「asks the wiki's git endpoint first, and goes on to the pages when it answers 200」、「requests nothing more and removes nothing when the repository has no wiki」、「does not read subrequest exhaustion on the probe as a repository without a wiki」。
- **R-2** — `src/poller-wiki.test.ts` 「never spends a fetch on GitHub's underscore UI links」、「indexes Home even though _pages omits it」、「indexes a page whose slug lost a character to routing」。
- **R-3** — `src/poller-wiki.test.ts` 「holds the fetch budget even when every page needs a second candidate」。
- **R-4** — `src/poller-wiki.test.ts` 「skips a page whose content hash is unchanged」。
- **R-5** — `src/poller-wiki.test.ts` 「reaches every page across runs instead of restarting at the head」、「persists the resume cursor and continues past it」、「wraps to the head when the cursor sits past the last page」、「does not break a deep wiki's multi-run drain」。
- **R-6** — `src/poller-wiki.test.ts` 「advances the cursor when the budget is smaller than the first page's candidate list」、「records the failure once the whole candidate list has 404ed」、「holds the budget for every page after the first」。
- **R-7** — `src/poller-wiki.test.ts` 「completes a lap across passes when pages exceed the fetch budget」、「keeps the lap anchor across passes and re-anchors once the lap closes」、「does not report a lap the cron already walked most of」、「opens a fresh lap when an explicit cursor overrides the stored one」。
- **R-8** — `src/poller-wiki.test.ts` 「reaps a page that survives in the index but not in the store」、「still reaps a store-only orphan」、「tears down the D1 rows even when the Vectorize delete throws」、「keeps the store record when the FTS5 delete fails, and retries it next run」、「keeps a page for retry when the store answers its DELETE with 500」、「reaps nothing when the page index could not be read」。`src/pipeline/embed-doc.test.ts` 「reports a wiki page as failed and leaves its store record alone」。
- **R-9** — `src/poller-wiki.test.ts` 「caps reaps per run and defers the rest」、「withholds the reap for a page the short enumeration dropped」、「reaps the genuinely deleted page in the same run it withholds a live one」、「withholds the reap when the existence probe cannot conclude」、「keeps the probe off the walk's fetch budget and bounds its cost」、「reaps a deleted page sitting behind a run of withheld candidates」、「caps the probes per run and defers the candidates it never reached」。「warns only, and still reaps, when the candidates are %s of the indexed pages」。
- **R-10** — `src/poller-wiki.test.ts` 「leaves no repo of the production six-repo run recording a failure」、「defers repos it cannot fund instead of walking them into exhaustion」、「brings a deferred repo to the head of the order on a later tick」、「stops before the limit on the steady-state run that threw in production」、「stops the whole run when the invocation reports subrequest exhaustion」、「holds the cursor on the page the wall interrupted」、「keeps an ordinary network error on the per-page axis」、「classifies the exhaustion message and nothing else」。
- **R-11** — `src/poller-wiki.test.ts` 「records an unobserved probe miss as inconclusive, not as a failure」、「still reports an observed all-404 miss as a failure」。
- **R-12** — `src/wiki-admin.workers.test.ts` 全件。運用ではレスポンスの `done` と cursor で観測できる。

## 実現

- [src/poller.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/poller.ts) — Wiki の検出・列挙・取得・周回・削除
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-wiki`
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — Wiki ページの索引
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — Wiki の言及エッジの削除
