# 索引の修復（管理 endpoint）

## 目的

通常の取り込みでは届かない索引の欠け・取り残し・古い世代の残りを、運用者や AI が repository 単位で測り、上限付きの呼び出しを重ねて直せるようにする。

## 要求

- **R-1 認証** — 管理 endpoint はすべて `POST` で、`ADMIN_TOKEN` ヘッダが Worker secret の `ADMIN_TOKEN` と完全一致するときだけ動く。一致しないときと、secret が未設定・空のときは 401。`GITHUB_TOKEN` ヘッダと bearer は認証として受け入れない。repository を対象にする endpoint は `repo=owner/repo` を要し、無ければ 400。
- **R-2 欠けた issue / PR の取り込み** — `POST /admin/backfill-issue-index` は、repository の issue 番号 1〜最大番号のうち、索引に issue / PR の行が無い番号を取り込む。本文 hash の一致による skip を飛ばして取り込む。GitHub に無い番号（404）は再試行せずに数える。1 回の上限は既定 15・最大 20 で、次の `cursor` を返す。`cursor` は取り込みに失敗した最初の番号を追い越さない。ただし GitHub に無い番号では止まらない。`dry_run=true` は取得も書き込みもせずに欠けの数を測る。
- **R-3 取り残した state の修復** — `POST /admin/backfill-issue-state` は、GitHub の `state=open` 一覧を全ページ読み、そこに無い索引済みの `open` 行を dense・sparse の両方で `closed` にする。埋め込みは作り直さない。修復は `open` → `closed` の一方向。一覧が打ち切られる（ページ上限に達する）ときは何もせず中断する。1 回の上限は既定 200・最大 1000 で、次の `cursor` を返す。dense の書き込みが失敗した行は sparse 側も `open` のまま残し、再実行で拾う。`dry_run=true` は数だけを報告する。
- **R-4 移行前の vector の削除** — `POST /admin/purge-legacy-vectors` は、旧形式の文書の vector ID（`{repo}#doc-{path}`）を repository tree の `.md` と、本文で渡した `paths` から組み直して削除する。再埋め込みはしない。64 バイトを超える ID は送らない。1 回の上限は既定 500・最大 2000 で、次の `cursor` を返す。一度に送る ID は、Vectorize が受け取る上限の 100 以下に区切る。tree の一覧が打ち切られたときはそれを報告する。`dry_run=true` は削除せずに同じ候補の数を報告する。
- **R-5 diff の watermark の移動** — `POST /admin/diff-watermark?repo=…&since=…[&phase=forward|backfill]` は、指定した段の diff の watermark を `since` に置く。`since` が無いか読めなければ 400。
- **R-6 再索引のやり直し** — `POST /admin/reset-hashes` は、repository の FTS5 の行を全種類消し、同じ種類すべての変更検出の状態（issue / PR・release・コメント・review の本文 hash、文書と diff の記録、Wiki の本文 hash、すべての watermark と cursor）を消す。その後の cron が、1 run ごとの上限の中で全件を埋め込み直す。
- **R-7 資料の識別の補修** — `POST /admin/backfill-source-identities` は、構造化ストアの既存のイベント ID から、索引の行のコメント・review の識別を上限付きで補う。GitHub の再取得や埋め込みは行わない。失敗したときは cursor を動かさない。
- **R-8 使わなくなった repository 名の削除** — `POST /admin/purge-repo` は、指定した名前の行を vector・全文索引・関係エッジ（その名前からのものと、消す行へ向くもの）・構造化ストア（記録と watermark）からすべて消す。検索の利用記録は消さない。`POLL_REPOS` にある名前は 409 で拒む。1 回の上限は行の数で既定 500・最大 500 で、`done` になるまで繰り返し呼ぶ。vector は、Vectorize が一度に受け取る上限の 100 ID 以下に区切って消し、行を消すのはその回の vector がすべて消えてから。途中の区切りで失敗したら行も記録も残し、呼び直せば続きから消える。`dry_run=true` は消さずに数だけを報告する。

ほかの面の管理 endpoint は各ページにある: `/admin/backfill-wiki`（[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)）、`/admin/backfill-fts-segments`（[全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)）、`/admin/backfill-edges`（[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md)）、`/admin/backfill-doc-sparse` と `/admin/doc-sparse-stats`（[文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md)）。

## 適用範囲

- `ADMIN_TOKEN` を Worker secret に設定したデプロイ。GitHub の読み取りは [Worker の GitHub 読み取り](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/worker-github-access.ja.md) の token を使う。
- cron ではなく人や AI が呼ぶ。恒久的に失敗する番号では `cursor` が進まないので、呼び出し側が `cursor` を指定して越える。

## 合格条件

- **R-1** — token が無い・空・一致しない（前方一致、余分な文字、大文字小文字違い、Worker の `GITHUB_TOKEN` の値を含む）とき、token を `GITHUB_TOKEN` ヘッダや bearer で送ったとき、Worker 側の token が未設定か空のときは、すべての管理 endpoint が 401 を返し、保存先にも外部にも触れない。token が合っていても `GET` では動かない。`repo` を要する endpoint は、無ければ 400。
- **R-2** — 索引の無い番号だけが取り込まれ、索引が全番号を覆っていれば何も書かれない。GitHub に無い番号は pipeline を呼ばずに数えられ、404 以外のエラーは「無い」と数えずに表に出る。上限で止まると止まった番号の `cursor` が返り、それを渡し続けると欠けが全部埋まる。失敗した番号の手前で `cursor` が留まり、未取り込みが残る間は `done` にならない。`dry_run` は取得も書き込みもしない。
- **R-3** — GitHub が `open` と示さない行だけが閉じられ、2 回目は何もしない。打ち切られた一覧からは答えない。GitHub のエラーを空の一覧と扱わない。Vectorize の読み取りはまとめて行い、一度に送る ID 数が上限を超えない。vector の無い行は数えた上で sparse 側の修復を止めない。
- **R-4** — tree の `.md` から組み直した旧 ID だけが削除され、現行の ID と衝突しない。明示した path が先に扱われ、両方にある path は 1 回だけ。`dry_run` は本番と同じ候補を数える。上限で止まると `cursor` が返り、渡し続けると残りが消える。削除はまとめて呼び、一度に送る ID は 100 を超えない。途中の区切りで失敗しても、同じ `cursor` で呼び直せばその範囲がすべて消える。
- **R-5** — 指定した段の watermark だけが `since` の時刻（UTC）に動き、もう一方は変わらない。`phase` の省略は `forward`。`since` が無い・空・読めないとき、`phase` が不明なときは 400 で、どちらも動かない。
- **R-6** — 指定した repository の issue / release の本文 hash・文書と diff の記録・Wiki の本文 hash・watermark と cursor・FTS5 の行が消え、ほかの repository のものは残る。Wiki のページの記録そのものは残る。内容の変わっていない Wiki のページと、遡りを終えた commit diff が、その後の cron で再び索引される。
- **R-7** — 未変更の旧行の識別が補われ、再実行しても結果が同じ。
- **R-8** — 上限で区切って呼び重ねると、指定した名前のものが 4 面すべてから消え、似た名前の repository のものは変わらない。削除で一度に送る ID は 100 を超えず、それより多い行を対象にした呼び出しも最後まで進む。vector の削除が失敗すると、途中の区切りでの失敗でも行も記録も変わらず、呼び直せば消える。巡回中の名前（大文字小文字違いを含む）と範囲外の引数では何も消えない。`dry_run` は数だけを返す。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/admin.workers.test.ts` 「admin endpoint authentication」。管理 endpoint の一覧は `src/index.ts` と突き合わせるので、増えた endpoint が検査から漏れると失敗する。
- **R-2** — `src/backfill-issue-index.test.ts` 全件。
- **R-3** — `src/backfill-issue-state.test.ts` 全件。`src/backfill-issue-state.workers.test.ts` 全件。
- **R-4** — `src/purge-legacy.test.ts` 全件。
- **R-5** — `src/admin.workers.test.ts` 「/admin/diff-watermark」。運用ではレスポンスの `watermarkKey` と `lastPolledAt` で観測できる。
- **R-6** — `src/admin.workers.test.ts` 「/admin/reset-hashes」。cron での埋め込み直しまで通して見るのは Wiki と diff。ほかの種類は消去までを確かめ、hash や記録が無いときに取り込むことは [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) のテストが見る。
- **R-7** — `src/memory-e2e.workers.test.ts` 「bounded historical ID backfill repairs unchanged stored events atomically and idempotently」、「event IDs repair unchanged legacy rows without embeddings, and versions/events never alias」。
- **R-8** — `src/purge-repo.workers.test.ts` 全件。

## 実現

- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — 管理 endpoint の認証と振り分け
- [src/backfill-issue-index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-issue-index.ts) — 欠けた issue / PR の取り込み
- [src/backfill-issue-state.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-issue-state.ts) — state の修復
- [src/purge-legacy.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/purge-legacy.ts) — 移行前の vector の削除
- [src/purge-repo.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/purge-repo.ts) — 使わなくなった repository 名の削除
- [src/vector-delete.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/vector-delete.ts) — vector の削除の区切りと、一度に送る上限
- [src/pipeline/legacy-vector-id.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/legacy-vector-id.ts) — 旧形式の vector ID
- [src/backfill-source-identities.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/backfill-source-identities.ts) — 資料の識別の補修
- [src/store.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/store.ts) — watermark と hash の消去
