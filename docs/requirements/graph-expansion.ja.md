# 関係グラフ（`graph_expand`）

## 目的

語が一致しなくても構造的に近い判断（Wiki の判断記録どうしの言及、issue / PR の `## Related Issues` に書かれた関係）を、キーワード検索とは別の軸で引けるようにする。

## 要求

- **R-1 言及エッジ** — Wiki ページを索引するとき、同じ repository の既知の Wiki slug（Wiki の一覧にあるページと、索引済みのページ）が本文に現れたら、そのページから相手への `mention` エッジを作る。相手が未索引でもエッジを記録する。抽出は文字列の照合だけで行う。
- **R-2 関係エッジ** — issue / PR の本文を埋め込んだとき、その item から出るエッジを本文の宣言で置き換える。
  - 対象は `## Related Issues` 見出しから次の見出しまでで、コードフェンスの中は読まない。
  - `- <関係>: <owner/repo>#<n> — ...` か `- <関係>: #<n> — ...` の行 1 つが 1 本のエッジになる。相手は `https://github.com/<owner/repo>/issues/<n>` か `/pull/<n>` の URL でもよく、番号の後ろに続く部分（`#issuecomment-…` など）は読まない。関係は `similar`・`previously-solved`・`failed-approach`・`supersedes`・`depends-on` の 5 つだけで、それ以外の語や、コロンの直後に相手が来ない行はエッジを作らない。
  - `#<n>` だけなら元と同じ repository とし、大文字小文字だけが違う repository 名は元の表記にそろえる。自分自身への参照は捨てる。同じ相手を 2 行に書いたときは先の行を残す。
  - メタデータだけの変更ではエッジに触れない。item の削除では、その item から出るエッジとその item へ向くエッジを消す。エッジの書き込みの失敗はログに残し、取り込み自体は失敗にしない。
- **R-3 辿り方** — 結果を起点に、エッジを向きを問わず `graph_hops`（1 か 2、既定 1）まで辿る。コメント・レビューの行（`issue_comment`・`pr_review`・`pr_review_comment`）は、それが属する issue / PR も起点に足し、その item の関係エッジに届くようにする。足した起点の `graph_from` は `owner/repo#n`。起点は、足した item も含めて `graph_results` に出さない。
- **R-4 既定で無効** — `graph_expand` は既定 `false`。`false` のときはグラフを読まず、応答に `graph_results` も含めない。
- **R-5 軸の分離** — `true` のとき、関係で届いた候補は `results` に混ぜず、別の配列 `graph_results` で返す。`graph_results` は `graph_hop` の昇順で並び、各要素は識別情報、`graph_hop`、`graph_from`（起点。issue / PR は `owner/repo#n`、Wiki はページの slug）、`graph_path`（辿った各段の種類）を持ち、score 系のフィールドを持たない。`count` はキーワード軸、`graph_neighbors` は関係軸の件数を数える。ツールの説明に、両軸に現れた候補・キーワードだけの候補・関係だけの候補の読み分けを書く。文書と Wiki の行の `url` はパスを符号化し、`#`・`?`・`%`・空白を含むパスでもそのページを指す。
- **R-6 issue / PR の行** — `graph_results` の issue / PR の行は、`url` に `https://github.com/<owner/repo>/issues/<n>`、`title` に構造化ストアに保存されたタイトル（無いか読めなければ `owner/repo#n`）を持つ。タイトルの取得失敗で検索を失敗させない。
- **R-7 エッジの作り直し** — `POST /admin/backfill-edges?repo=owner/repo` は、索引済みの Wiki 本文から言及エッジをまとめて作り直す。GitHub を読み直さない。`kind=issue` を付けると、索引済みの issue / PR 本文から関係エッジを同じように作り直す。1 回の呼び出しで 1 バッチ（`cursor`・`limit`、既定 50、最大 200）を処理し、返った `nextCursor` を `done` になるまで渡し直す。索引の本文が埋め込み入力の上限で切れている item と Wiki ページはエッジに触れず、`truncatedSkipped` に数える。Wiki の一覧は読み直さないので、未索引の相手は、既に記録のあるものだけを本文と照らす。同じ本文で再実行しても同じエッジになる。

## 適用範囲

- `search` の search mode で `graph_expand: true` を指定したとき。
- Wiki の判断記録は読み取り専用として残り、新しい判断は issue のコメントと `## Related Issues` に残る。
- repository の文書（`doc`）はエッジの端点にならない。

## 合格条件

- **R-1** — 本文に現れた既知の slug ごとに、相手の vector ID へ向く `mention` エッジが 1 本できる。より長い slug の一部、自分自身、知らない slug、別の repository のページにはできない。Wiki の一覧にあれば、まだ索引されていないページへもできる。索引し直すとエッジが置き換わる。model は埋め込みにしか使わない。
- **R-2** — 5 つの関係ラベルが、同じ repository・別 repository の相手とともに読まれる。相手を issue / PR の URL で書いても同じで、ほかのホストや issue / PR 以外の URL は読まれない。節の外の行、次の見出しの後、コードフェンスの中、知らない語、リスト以外の行、自分自身への参照からはエッジができない。本文を編集するとエッジが置き換わり、節が消えるとエッジも消える。削除の後、両方向のエッジが残らない。Wiki の言及エッジは関係エッジの書き換えで変わらない。
  - 失敗時: エッジの書き込みが失敗しても item の取り込みは成功する。
- **R-3** — 1 hop・2 hop で関係を種類つきで辿れる。最上位がエッジを持つ issue へのコメントのとき、エッジの先が `graph_results` に出て、issue 自身は出ない。
- **R-4** — `graph_expand: false` の応答に `graph_results` が無く、`results` は `true` のときと同じ。グラフの表も読まない。`graph_expand` を省いたときも同じ。
- **R-5** — 関係軸の要素に score が無く、起点と hop の距離を持つ。キーワード軸と関係軸の分け方と読み分けが契約と説明に載っている。`#`・`?`・`%`・空白を含むパスの文書と Wiki の行の URL は符号化され、`doc_path`・`wiki_path` は元のまま。
- **R-6** — issue / PR の行が開ける URL と `owner/repo#n` を持ち、Wiki の行は URL・path・タイトルを持つ。path の無い行のタイトルは vector ID になる。
- **R-7** — issue と PR の本文から、バッチをまたいで関係エッジができる。ほかの種類の行は読まない。タイトルの行を本文として読まない。切れた item の既存のエッジは残る。2 回目の実行でも同じエッジになる。Wiki の作り直しは、消えたエッジを戻し、本文に無いエッジを消す。未索引の相手へのエッジは、本文に言及がある限り残る。本文が切れた長いページのエッジには触れない。GitHub も model も呼ばず、ほかの repository に触れない。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/graph-wiki.workers.test.ts` 「wiki mention edges at indexing」。
- **R-2** — `src/graph.test.ts` 全件。`src/graph.workers.test.ts` 「writes one typed edge per line and traverses them with the relation as path kind」、「replaces the edges on a body edit and clears them when the section is gone」、「deleteEdgesForVector removes both the item's own edges and the edges pointing at it」、「leaves wiki mention edges alone: the two writers never share a source vector ID」。`src/poller.test.ts` 「rebuilds edges for embedded items only, from the fetched body」、「does not let a failed edge write fail the item」。webhook 側は [Webhook 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.ja.md) R-9。
- **R-3** — `src/graph.workers.test.ts` 「writes one typed edge per line and traverses them with the relation as path kind」、「reaches the issue's related-issue edges when the top result is a comment」、「adds each parent once, names none already in the results, and adds none for non-comment rows」。2 hop は `src/memory-e2e.workers.test.ts` 「issue Related Issues edges: url/title/graph_from, confirmed cross-repository two-hop path, rolled_back」。
- **R-4** — `src/graph-wiki.workers.test.ts` 「graph_expand off」。
- **R-5** — `src/mcp-stateless-contract.test.ts` 「publishes the keyword / relationship axis split with its triage rule」、「carries no ranker score of any kind」、「keeps origin and hop distance as the axis's own ordering context」。URL の符号化は同じファイルの 「encodes #, ?, % and a space in a %s row's link and leaves its path as stored」（`%s` は `doc` / `wiki_doc`）。
- **R-6** — `src/mcp-stateless-contract.test.ts` 「gives an issue / PR row an openable url and its owner/repo#n name」、「resolves the wiki surface: url, path field, title」、「falls back to the vector id as title when the row carries no path」、「inlines content only when the caller asked for it」。
- **R-7** — `src/graph.workers.test.ts` 「rebuilds edges from the stored body of issues and PRs, batch by batch」、「does not read the title line as the body」、「leaves a truncated item's edges alone instead of rebuilding them from a cut body」、「skips a row stored under another vector ID than the item's current one」。Wiki の作り直しは `src/graph-wiki.workers.test.ts` 「/admin/backfill-edges for the wiki」。

## 実現

- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — エッジの抽出・書き込み・削除・辿り方
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — `graph_results` の組み立て
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-edges`
- [migrations/0002_graph_edges.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0002_graph_edges.sql) — エッジの表
