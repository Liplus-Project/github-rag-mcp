# Webhook 取り込み

## 目的

GitHub で issue・PR・release・コメント・review・push が起きたとき、cron を待たずに索引へ反映し、検索が最新の状態を返せるようにする。

## 要求

- **R-1 受け付けの検証** — `POST /webhooks/github` は、送信元が GitHub の webhook 用 IP で、かつ `X-Hub-Signature-256` が `GITHUB_WEBHOOK_SECRET` による本文の HMAC-SHA256 と一致するときだけ処理する。IP は IPv4・IPv6 とも GitHub の meta API が `hooks` で返す範囲と照合し、IPv6 の表記の違い（`::` の省略、大文字小文字）は同じアドレスとして、IPv4 射影アドレス（`::ffff:a.b.c.d`）は IPv4 として扱う。範囲が取れないときは組み込みの範囲を使う。送信元は `CF-Connecting-IP` で見る。Cloudflare を通った要求には必ず付くヘッダなので、無い要求はローカル実行とみなして IP の照合だけを省く。IP が範囲を外れるか、アドレスとして読めなければ 403、署名が無いか一致しなければ 401、secret が未設定なら 500 を返し、何も書かない。
- **R-2 対象イベント** — `issues`、`pull_request`、`release`、`push`、`issue_comment`、`pull_request_review`、`pull_request_review_comment` を処理する。それ以外のイベントには 202 と `action: "ignored"` を返し、何も書かない。
- **R-3 issue / PR / release** — 作成・更新の配信では、本文が変わっていれば埋め込みを作り直して dense・sparse の両索引と構造化ストアを更新する。本文が同じで state・label・milestone・assignee だけが変わったときは、埋め込みを作り直さずに両索引のメタデータを更新する（[埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-4）。削除の配信では dense・sparse の両索引と構造化ストアから消す（R-5）。
- **R-4 コメントと review** — issue / PR のコメント、PR の review、行コメントを親の issue / PR 番号に紐づけて索引する。送信者のログインが `[bot]` で終わるもの、前後の空白を除いた本文が 10 文字未満のものは索引しない。
- **R-5 削除の取り残し防止** — issue・PR・release・issue / PR のコメント・行コメントの削除と、review の取り下げ（`dismissed`）の配信では、dense 索引・sparse 索引と、issue / PR なら関係エッジを消す。1 つが失敗しても残りの削除を試みる。構造化ストアの記録は、これらがすべて消えたときだけ消す。いずれかの削除、または記録の削除が失敗したときは 503 と `result: "partial_delete"` を返す。もう無いものの削除は成功として扱うので、同じ配信を送り直せば削除が完了する。
- **R-6 push の diff** — 既定ブランチへの push だけを扱う。push に含まれる commit ごとに、変更された file 1 つを 1 件の diff として索引する（commit message・file path・patch を入力にする）。削除済みのファイルや `.md` 以外のファイルも対象にする。GitHub がテキストの patch を付けずに返す file（バイナリ、submodule の変更、大きすぎる diff）は索引しない。
- **R-7 push の文書** — 既定ブランチへの push で追加・変更された `.md` 文書を索引し直す。同じ push の中で追加と削除が重なったときは、後の commit の操作を採る。パスに `#`・`?`・`%`・空白を含む文書も、パスの各部分を符号化した URL で読む。記録には repository tree と同じ blob SHA を残し（BOM のある文書も含む）、次の cron で埋め込み直さない。
- **R-8 push での文書削除** — push で消えた `.md` 文書は、Vectorize・D1 FTS5・構造化ストアの 3 面をそれぞれ独立に消す。1 面の失敗で他の面の削除や、後続の文書の削除を止めない。構造化ストアの記録は他の 2 面が消えたときだけ消す。応答の `deleted` は 3 面すべてが消えた文書の数で、`removed - deleted` が部分失敗の数になる。
- **R-9 関係エッジ** — issue / PR の本文を埋め込んだ配信では、その本文（`## Related Issues` と、ほかの issue / PR への参照）から関係エッジを作り直す。メタデータだけの配信ではエッジに触れない。削除の配信では、その item から出るエッジとその item へ向くエッジの両方を消す（[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md) R-2・R-8）。

## 適用範囲

- GitHub App の webhook を Worker の `/webhooks/github` に向けて設定したデプロイ。
- webhook で取りこぼした変更や、webhook を設定する前の履歴は [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) が補う。Wiki には webhook が無いため、[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md) だけが扱う。

## 合格条件

- **R-1** — GitHub の公開例の署名を持つ本文が受け付けられる。本文を 1 バイトでも変える、secret を変える、署名の形が崩れている（接頭辞なし・空）ときは 401 で、どの索引にも書き込みが起きない。署名が正しくても、範囲外の IPv4・IPv6 とアドレスとして読めない値は 403 で、書き込みが起きない。範囲内の IPv4・IPv6 は表記によらず受け付けられ、範囲が取れないときも GitHub の IPv4・IPv6 は受け付けられる。`CF-Connecting-IP` の無い配信は、署名が正しければ受け付けられ、署名が無ければ 401 になる。
- **R-2** — 対象外のイベント（例: `star`）に 202 と `action: "ignored"` が返る。
- **R-3** — issue の本文を変えると、検索で新しい本文が返る。label だけを変えると、埋め込みの呼び出しが起きずに label の絞り込み結果が変わる。削除した issue は検索にも時系列スキャンにも出ない。削除した release を同じタグ・同じ本文で作り直すと、検索に出る。
- **R-4** — `[bot]` の送信者のコメントと 10 文字未満のコメントが検索に出ない。ログインに `bot` を含むだけの人間のコメントは索引される。
- **R-5** — 6 種のイベントのそれぞれで、dense・sparse・関係エッジ（issue / PR）・記録のいずれかの削除が失敗すると 503 が返り、ほかの索引側の面は消えて、記録が残る。同じ配信を送り直すと削除が完了し、もう一度送っても成功する。
- **R-6** — 既定ブランチ以外への push では何も索引されない。既定ブランチへの push の後、`type: "diff"` の検索でその commit の各 file が引ける。
- **R-7** — push で変えた `.md` の新しい内容が検索で返る。`#`・`?`・`%`・空白を含むパスの文書も、その文書の本文が読まれる。push で入れた文書は、BOM の有無によらず、内容が同じままの cron で本文の取得も埋め込みもされない。
- **R-8** — Vectorize の削除が失敗しても FTS5 行と記録の削除が試みられ、FTS5 の削除が失敗したときは記録が残る。push に文書の削除が無ければ削除処理は走らない。
- **R-9** — 本文を編集すると関係エッジが新しい本文どおりに置き換わり、メタデータだけの配信ではエッジが変わらない。削除の配信の後、その item を端点に持つエッジが残らない。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/webhook.test.ts` 「accepts a signature matching GitHub's published example vector」、「rejects a tampered body」、「rejects a wrong secret」、「rejects malformed / unprefixed / empty signatures」。入口からの 403・500・401 と、何も書かれないことは `src/webhook-ingestion.workers.test.ts` 「answers 403 and writes nothing when the sender is outside GitHub's hook ranges」、「indexes the same delivery from inside GitHub's hook ranges (%s)」（`%s` は送信元のアドレス）、「answers 403 and writes nothing when the sender address is unreadable」、「indexes a delivery without CF-Connecting-IP, still requiring the signature」、「answers 500 and writes nothing when the secret is unset」、「answers 401 and writes nothing when the signature is missing or does not match」。アドレスの表記と範囲の境界、組み込みの範囲は `src/github-ip.test.ts` 「reads %s as the listed address」、「rejects %s, next to a listed address or range」、「rejects %j, which is not an address」、「matches an address only against ranges of its own family」、「skips an unreadable range and still matches the others」、「falls back to the built-in ranges when GitHub's are unavailable」。
- **R-2** — `src/webhook-ingestion.workers.test.ts` 「indexes the %s event」、「ignores the %s event and writes nothing」（`%s` はイベント名。前者は処理する 7 種）。
- **R-3** — メタデータだけの更新は `src/pipeline/embed-issue.test.ts` 「writes both the dense and the sparse side, then advances the baseline」ほか（[埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-4）。入口からは `src/webhook-ingestion.workers.test.ts` 「follows a metadata-only change in both indexes without embedding」。本文の更新と削除の配信は同じファイルの「re-embeds an edited $name body and updates both indexes and the store」、「removes a deleted $name from both indexes and the store and leaves the others」（`$name` は `issue` / `pull request` / `release`）。作り直した release は同じファイルの「indexes a release re-created with the same tag and body after its deletion」。
- **R-4** — `src/pipeline/ingest-filter.test.ts` 「flags [bot]-suffixed logins」、「passes human logins (including ones containing 'bot')」、「rejects short / whitespace-only bodies」、「accepts bodies whose trimmed length is at or above the floor」。
- **R-5** — `src/webhook-comment-deletion.workers.test.ts` 「$event: handles $failure and explicit redelivery」（`$event` は `issues` / `pull_request` / `release` / `issue_comment` / `pull_request_review` / `pull_request_review_comment`。`$failure` は `vector` / `fts` / `store-response` / `store-throw` / `none` と、`issues`・`pull_request` では `edges`）。
- **R-6** — diff の埋め込みは [埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-5 のテストが見る。push の配信から索引までと既定ブランチの判定は `src/webhook-ingestion.workers.test.ts` 「indexes one diff per file of each commit pushed to the default branch」、「indexes nothing for a push to another ref」、「takes the default branch from the repository, not from a fixed name」。
- **R-7** — `src/webhook-ingestion.workers.test.ts` 「indexes added docs and re-indexes modified ones with their new content」、「keeps a doc a later commit of the same push adds back」、「drops a doc a later commit of the same push removes after it was %s」（`%s` は `added` / `modified`）。URL の符号化は `src/webhook-ingestion.workers.test.ts` 「reads a pushed doc whose path has #, ?, % and a space from its encoded URL」。cron との一致は同じファイルの「leaves a pushed doc, with or without a BOM, unchanged for the next cron」、全文保存が有効のときは [文書の全文索引と一致箇所 R-2](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) の BOM のテスト。
- **R-8** — `src/webhook-push-docs.test.ts` 「tears down all three surfaces for a removed doc」、「keeps tearing down the later surfaces when Vectorize fails」、「keeps the store record when the FTS5 delete fails」、「keeps tearing down the other surfaces when the store DELETE fails」、「does not count a doc as deleted when the store answers the DELETE with 500」、「keeps reaping later docs after one of them fails」、「leaves the reap alone when the push removed no docs」。
- **R-9** — `src/webhook-issue-edges.workers.test.ts` 「rebuilds edges on an embedded edit and leaves them on a metadata-only delivery」、「tears down both directions on a deleted delivery」。

## 実現

- [src/webhook.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/webhook.ts) — 受け付けの検証とイベントごとの処理
- [src/github-ip.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/github-ip.ts) — GitHub の webhook 用 IP の判定
- [src/pipeline/embed-issue.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-issue.ts) — issue / PR の索引
- [src/pipeline/embed-release.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-release.ts) — release の索引
- [src/pipeline/embed-comment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-comment.ts) — コメントと review の索引
- [src/pipeline/ingest-filter.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/ingest-filter.ts) — bot と短い本文の除外
- [src/pipeline/embed-diff.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-diff.ts) — diff の索引
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — 文書の索引
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — 関係エッジの抽出と削除
