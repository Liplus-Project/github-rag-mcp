# 取り込みの判断の理由

webhook・cron・Wiki・埋め込み・修復について、今の形を選んだ理由と、採らなかった案を残す。何を満たすかは `docs/requirements/`、部品と約束は [取り込みの構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/ingestion-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## run 予算

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-1〜R-4

- **cron を 4 本に分ける。** 予算は呼び出しごとに新しくなる。重い面を 1 本ずつにすれば、面どうしが予算を奪い合わない。知らない cron 式を何もせずに終えるのは、`wrangler.toml` に行を足しただけで「全部の面を 1 回で」という形に黙って戻るのを防ぐためである。
- **予算は 1 回の呼び出しに 1 つで、全 repository が共有する。** repository ごとの上限は、`POLL_REPOS` が増えると足し算で上限を超える。
- **外向きと内部の上限は文書の値を使う。** 外向き 50、内部サービス 1,000（2026-12-29 に [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests) で確かめ直した。redirect の 1 回ごとに数えることも書いてある）。Paid の既定は 10,000 である。
- **Workers AI を外向きに数えるのは、本番の記録で決めた。** Workers AI・Vectorize・Durable Object がどちらに入るかは文書に無い。上限に当たった 8 run（2026-08-15T03:45Z と 2026-11-30 の 7 run）のすべてで、拒まれたのは「外向き request と Workers AI の呼び出し」のちょうど 51 個目で、その後も Durable Object・Vectorize・D1 は成功し続けた。
- **D1 の 50 は、今の文書の値より低い。** 決めたときは文書の値として 50 を採った。その時も守られている形跡は無く、62 query を拒まれずに終えた run があった。2026-12-29 の [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) は Free で 1,000 と書いている。50 に従った理由は、issue・release・コメント・diff の面では、拒まれた FTS5 の書き込みがログに出るだけで再試行されないことだった。上げるかどうかはまだ決めていない。
- **上限の手前で止め、当たってからの後始末に頼らない。** 拒まれ始めると呼び出しの終わりまで続き、途中で止まった仕事が失敗として残る。
- **順序を毎時ずらす。** 並び順のまま使うと、前の repository が必要な分を取り、いつも同じ末尾が残りを受ける。offset は予定時刻から導くので、保存する物も schema も要らず、同じ時刻なら同じ順になる。

## ETag の据え置き

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-5、R-7、R-13

- **3 つの面の条件を 1 つにそろえる。** 「やり残しがあれば保存しない」だけにして、理由を問わない。面ごとに条件を書くと離れていく。release の面は件数の上限だけを、文書の面は 2 つの上限だけを見ていて、どちらも埋め込みの失敗では ETag を更新し、再試行の印が付いた項目が、同じ面の無関係な項目が変わるまで待たされた。
- **`lastPolledAt` は進める。** 据え置いた run も、動いたことが見える。
- **release と文書の loop に、埋め込みの上限を別に置かない。** 件数の上限（各 10）が 50 より小さく、置いても到達しない。到達しない分岐があると、読み手は「それも ETag を据え置くべきか」を判断できず、上の穴が曖昧さに見えていた。
- **その大小はテストで確かめる。** 件数の上限は実際に調整される（コメントの取得は 30 から 10 に下げた）。50 より上げてテストが落ちたら、新しい値が誤りという意味ではない。その loop に埋め込みの上限を戻し、見送った項目を ETag の据え置きの条件に入れる、という意味である。

## issue と PR の watermark

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-6、[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) R-2・R-3

- **取得が届いた所と、索引に載った所を別に扱う。** 前者は上限でしかない。以前は取得が届いた所へ watermark を置き、「取得の数 − 埋め込みの数」の速さで取りこぼしていた。古い順に読むので、予算は必ず新しい端で尽きる。2026-08-03 の測定で、対象 repository の issue / PR の約 55% が索引に無かった。番号の連続した欠けにならないのは、脱落が番号ではなく `updated_at` の順に起きるためである。
- **1 秒手前に置く。** GitHub の `since` が、境界の項目自身を含むようにする。
- **修復は番号を cursor にする。** 時刻で同じ集合を辿ると、取りこぼしを生んだ順序をそのまま持ち込む。
- **修復は本文 hash の一致を無視する。** 埋め込みの後で FTS5 の書き込みに失敗した行は hash が一致していて、見れば永久に飛ばされる。
- **cursor は失敗した番号を越えない。** 上限を大きく取りすぎても、失うのは 1 回の呼び出しで、項目ではない。結果が「上限の値が予算をどれだけ正しく写すか」に依らなくなる。GitHub に無い番号は何度試しても取り込めないので例外にする。
- **取り残した state には専用の修復が要る。** 比較の基準がもう GitHub と一致しているので、通常の poll では届かない。
- **state の修復は `open` → `closed` だけ。** 欠陥が生んだ向きに合わせた。一覧に無いことが閉じる根拠なので、一覧が打ち切られたら何もしない。

## commit diff

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-9・R-10

- **diff を索引し続ける。** diff は判断の履歴そのもので、全版の文書を持たずに変更を持てる。検索の枠を奪う分は、索引ではなく表示で畳む。
- **commit の数だけでなく file の数でも抑える。** 1 commit は最大 300 file を運び、費用が 2 桁違う。`POLL_REPOS` の末尾の repository にある 44 file の commit で、3 つの batch がすべて拒まれ、毎回同じ所で止まり続けた。
- **file の上限は repository の数から導く。** repository は通常の commit で増える。
- **間引かず、分けて取り込む。** 索引済みの path を読み戻さないと、毎回同じ先頭を索引し直して終わらない。読み戻しの失敗を「まだ何も無い」と読むと、黙って先頭からやり直す。
- **済んだかどうかは dense の側だけで決める。** FTS5 の側を条件にすると、FTS5 の障害が diff の面をすべて止める。vector は既に入っていて、sparse は作り直しでそろう。
- **見えない欠けより、見える停止を選ぶ。** 失敗し続ける commit はその段を止める。ログに境目の commit が出て、`/admin/diff-watermark` で動かせる。

## 文書の削除

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-12、[Webhook 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.ja.md) R-8

- **面ごとに独立に消し、記録を最後にする。** 削除の候補は記録から読む。ほかの面に行が残ったまま記録を消すと、その行は二度と拾われず、消した文書が検索に出続けた。
- **cron の削除に件数の上限を置く。** 1 つの PR が 66 件の `.md` を消せば、全部が 1 run に来る。消した文書の記録は無くなるので、残りは減るだけである。
- **push の削除には置かない。** 件数は event が決め、溜まった分ではない。残ったものは cron が拾う。
- **書き込みでも、文書と Wiki は FTS5 の失敗で全体を失敗にする。** 記録が古い版のままなら、次の poll がやり直す。

## コメント

要求: [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-8

- **取得に失敗した親も越える。** 留めると、毎回失敗する親 1 件が全体を止める。次の周でもう一度読む。
- **位置のずれを受け入れる。** 更新された親は一覧の前へ移るので、cursor の親が 2 度読まれることがある。越えた親が消えると、別の親 1 件が次の周へ遅れる。

## Wiki

要求: [Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)

- **拡張子は `md` と `markdown` だけを試す。** 外れるたびに外向きの request を 1 つ使う。
- **`Home` は常に加える。** 実在するのに `_pages` に現れない。
- **リンクの文字を 2 つ目の名前にする。** slug はタイトルから元に戻せない。`E. Li+language` の slug は `E.-Li-language` で、file は `E.-Li+language.md` である。
- **本文の hash で変化を見る。** git の blob SHA は、Wiki の git の smart HTTP を話さないと得られない。
- **続きから歩く。** 毎回先頭から歩いた実装では、20 番目より後ろに永久に届かず、77 ページの Wiki の大半が索引されていなかった。
- **取得は HTTP の試行で数える。** ページで数えると、候補の多いページが上限を超える。
- **先頭ページだけは、候補を予算より優先する。** 予算で切った確認は「404 を見た」ことにならないので、cursor を進めない。予算が 1 ページの候補の数より小さいと、同じページを永久に試し続ける。超えるのは pass に 1 度、最大 3 request である。
- **周回の完了を、起点に戻ったことで決める。** 「1 回で全ページを見た」は、予算よりページが多い Wiki では真にならず、「`done` まで呼ぶ」手順が終わらなかった。
- **見た 404 と、見られなかった失敗を分けて数える。** 両方を同じ文言で報告していたので、実在する 8 ページが無いように読めた。見られなかったページでも cursor は進める。届かない 1 ページが全体を止めないためである。
- **枯渇した存在確認を「Wiki なし」と読まない。** 見られなかったことは、無いことの証拠ではない。

### 消えたページ

- **候補は記録と FTS5 の行の和集合にする。** 記録に無く索引だけに残ったページは、記録との差分では見えない。名前を変えた 8 ページが、数か月検索に出続けた。
- **消す前に、ページそのものを問い合わせる。** `_pages` が少なく返る部分的な失敗は、本当の削除と集合では区別できない。1 run 5 件の上限は、遅くするだけで止めない。
- **問い合わせ先は raw にする。** 2026-08-01 の測定では、無いページの描画側の URL は Wiki の先頭へ 302 で移って 200 になり、無いことが分からない。
- **見送りは確認の枠だけを使う。** 削除の枠に付けると、候補の並びが決まっているので、同じ見送りが毎回枠を埋め、その後ろの本当に消えたページに届かない。
- **割合の警告は何も決めない。** 大きな整理と一覧の欠けを、割合では区別できない。

## 文書の全文

要求: [文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) R-1〜R-4

- **先頭の索引とは別の表と FTS にする。** 先頭の FTS に全文を入れると、既定の検索の語の集合と IDF が変わる。
- **先頭の世代を、アプリではなく trigger で数える。** 既定の取り込みは 0009 より前と同じ SQL のままにする。本文の後半だけが変わると、先頭の本文・時刻・版がどれも同じままの更新があり、値の比較だけでは見分けられない。
- **版だけが古い資料を、競合のまま残さない。** 全文保存が無効の間に更新された資料は、索引の行の版が前のままになる。これを競合とすると、二度と準備できない。原文・hash・先頭を確かめ直せるなら、版を直して結ぶ。
- **戻り先は D1 Time Travel にする。** 2026-10-13 の本番の確認で、D1 全体の export は FTS5 の仮想表に対応せず失敗し、バックアップは作れなかった。Time Travel の info は成功して bookmark を控えた。restore は実行しておらず、復元の手順は検証していない（[当時の記録](https://github.com/Liplus-Project/github-rag-mcp/issues/284#issuecomment-6148402173)）。仮想表のある database を export できないことは、2026-12-31 に [D1 の文書](https://developers.cloudflare.com/d1/best-practices/import-export-data/) で確かめ直した。

## 埋め込みの batch

要求: [埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-5

- **費用は「件数 × 最長」で数える。** `bge-m3` の 1 回の呼び出しの上限は文書に無く（文書にある 8192 トークンは入力 1 件の上限）、拒まれた応答（`3030: Max context reached 60678 tokens but model supports only 60000`）から決めた。4 件の拒否の値はどれも件数で割り切れた（18 × 3371 = 60678、17 × 3789 = 64413、20 × 4296 = 85920、16 × 4296 = 68736）。後の 2 件は同じ commit を違う件数で送ったもので、1 件あたりの値が変わらない。endpoint は、すべての入力を最長に合わせて数えている。
- **合計を抑える形は 3 度失敗した。** どの単位で足しても、合計は endpoint の式に出てこない。

  | 単位 | 外れ方 |
  |---|---|
  | token の推定（ASCII を 3 文字 / token） | diff の patch は約 1.4 文字 / token で、約 2.1 倍甘かった。60678 と 64413 の batch を 30000 に収まると判定した |
  | 文字数 | 語彙に無い文字は UTF-8 のバイトに分かれ、日本語の 1 文字が 3 token になりうる。60000 文字以下の batch が 68736 token になった（1 文字 1.146 token） |
  | UTF-8 のバイト数 | 甘くはなかったが、拒否の値は 1 も動かなかった |

- **1 入力はバイト数で測る。** 推定ではなく上界である。tokenizer の最も細かい分け方がバイトなので、1 token は必ず 1 バイト以上を使う。足す 3 は、前後の `<s>` と `</s>`、語の境目の印が独立した token になる分で、入力ごとに足す。batch に 1 度だけ足すと、小さい入力が多い batch で足りなくなる。
- **残る前提は、NFKC の正規化がバイト数を増やさないこと。** アラビア文字の合字や CJK の組文字では増えるが、入力の大半がそれで占められていない限り超えない。
- **大きさで並べ替えない。** 似た大きさをまとめれば呼び出しは減るが、入力と vector の位置の対応を保つために、並べ替えを呼び出し側へ返すことになる。file の上限の最悪の場合には効かない。
- **余裕を取らない。** 構成上超えない上界に余裕は要らず、batch が 1 つ増えるたびに Workers AI と Vectorize の呼び出しが 1 回ずつ増える。
- **1 件で上限を超える入力も送る。** 落とすと、その file が索引から消える。
- **超過は一時的な失敗ではない。** 同じ commit が毎回同じ値で拒まれ、watermark が止まり続ける。

## メタデータだけの変更

要求: [埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-4

- **どちらかの書き込みに失敗したら、比較の基準を進めない。** 基準は `IssueStore` の記録そのものである。state だけの変更は、埋め込みの経路が待っている本文の変更を連れてこないので、基準を進めると取り残しが永久になる。
- **dense と sparse を独立に書く。** vector の無い行でも sparse の state は直す。
