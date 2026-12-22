# 埋め込みと索引への書き込み

## 目的

取り込んだ GitHub の項目を、dense（Vectorize）と sparse（D1 FTS5）の両方の索引に同じ内容で書き込み、失敗しても次の取り込みで必ずやり直せる状態を保つ。

## 要求

- **R-1 埋め込みの入力** — 埋め込みモデルは `@cf/baai/bge-m3`（1024 次元、cosine）。入力は、issue / PR / release が title と本文、文書と Wiki が path と本文、diff が commit message と file path と patch、コメントと review が投稿者名と本文。1 入力は 8000 文字で切る。
- **R-2 変更の検出** — issue / PR / release は `sha256(title + "\n\n" + body)`、文書は blob SHA、Wiki は本文の SHA-256 で変化を判定し、変わっていない項目は埋め込みを作り直さない。diff は追記だけで、一度索引した `(commit_sha, file_path)` は作り直さない。
- **R-3 両索引への書き込み** — 埋め込んだ項目は、同じ vector ID で Vectorize と D1 FTS5 の `search_docs` に書く。FTS5 の振り分け先は、diff が trigram（コード）側、それ以外が自然言語側（[全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md) R-1）。
  - issue / PR / release / コメント: FTS5 の書き込みに失敗しても Vectorize の書き込みは取り消さない。次の再索引で sparse 側をそろえる。
  - 文書と Wiki: FTS5 の書き込みに失敗したら、その項目の書き込み全体を失敗とし、構造化ストアは古い版のままにする。次の取り込みがやり直す。
- **R-4 メタデータだけの更新** — 本文が同じで state・label・milestone・assignee だけが変わったときは、埋め込みを作らずに dense・sparse 両方のメタデータを互いに独立に書く。両方が成功したときだけ構造化ストアの比較基準を進め、どちらかが失敗したら基準を進めず、次の poll / webhook で再試行させる。Vectorize に vector が無い項目でも sparse 側は更新する。
- **R-5 diff の batch 分け** — 1 commit の file 群をまとめて埋め込む。1 回の呼び出しの費用は「入力件数 × その batch で最長の入力」で、各入力の長さは UTF-8 バイト数に 3 を足した値で数える。この費用が 60000 を超えないように batch を分ける。入力の順序は変えない。単独で 60000 を超える入力は単独の呼び出しで送る。1 batch の失敗は、その batch の file だけを失敗にする。
- **R-6 失敗の再試行** — 埋め込みに失敗した項目は、未完了と分かる形で残し、次の run で再試行される（issue / release は空の本文 hash、文書は進んでいない blob SHA）。
- **R-7 vector ID** — vector ID は `{面ごとの prefix}:{base64url(sha256(NUL 区切りで連結した部品))}` で、同じ入力からは同じ ID になり、64 バイト以下に収まる。面が異なれば同じ部品でも衝突しない。
- **R-8 dense のメタデータ** — vector は repository、種類、state、label（`label_0`〜`label_3` と CSV）、milestone、assignee（`assignee_0`〜`assignee_1` と CSV）、更新時刻、release の tag、文書 path、diff の commit SHA・file path・file status・commit 日時・author・blob SHA を持つ。repo・種類・state・milestone・文書 path は検索前の絞り込み（pre-filter）に使い、`label_0`〜`label_3` と `assignee_0` はメタデータ索引を持つ。

## 適用範囲

- webhook（[Webhook 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/webhook-ingestion.ja.md)）、cron（[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md)、[Wiki 取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/wiki-ingestion.ja.md)）、索引の修復（[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md)）のすべての取り込み経路。
- Vectorize のメタデータ索引は 1 index に 10 個までで、新しく作った index に R-8 の割り当てを設定する。Vectorize のメタデータ絞り込みはフィールド間の OR を持たないため、label と assignee は検索後の絞り込みで扱う（[検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-4）。

## 合格条件

- **R-1** — 8000 文字を超える本文が 8000 文字で切られ、null の本文が空として扱われる。diff の入力に file path が、コメントの入力に投稿者名が入る。
- **R-2** — 本文 hash の式が固定され、title と本文の境目を変えると hash が変わる。索引済みの diff を再び処理しても埋め込みが起きない。
- **R-3** — 文書・Wiki の FTS5 書き込みが失敗したとき、その項目が失敗として報告され、構造化ストアの記録が変わらない。FTS5 行が入った後で記録が書かれる。issue / PR / release / コメント（review を含む）では、FTS5 の書き込みが失敗しても vector が残り、項目は埋め込み済みとして記録される。
- **R-4** — state だけの変更で dense・sparse の両方が書かれ、基準が進む。どちらかの書き込みが失敗すると基準が進まず、次の配信で再び書かれる。vector の無い項目でも sparse 側の state が変わり、基準が進む。
  - 失敗時: 何も変わっていない配信では、どちらの書き込みも起きずに基準だけが進む。
- **R-5** — 通常の commit は 1 回の呼び出しで済み、どの batch も費用が 60000 以下で、全入力がちょうど 1 回ずつ順序どおりに送られる。本番で拒否された batch の形（18 file・16 file の日本語・44 file）が複数の batch に分かれる。1 batch が拒否されても他の batch の file は索引される。
- **R-6** — 埋め込みに失敗した項目が次の run で再び処理される（[定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-6、R-7、R-11）。
- **R-7** — 同じ入力の ID が一致し、非常に長い入力でも 64 バイト以下で、空白を含む部品の連結が衝突しない。
- **R-8** — 種類ごとに、vector が要求の項目を持つ。label は並べ替えた先頭 4 つが `label_0`〜`label_3` に、全部が CSV に入り、余った欄は空になる。メタデータだけの更新でも同じ項目が書かれる。導入手順（日英）が、絞り込みに使う項目のメタデータ索引をすべて作る。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/pipeline/hash.test.ts` 「prepareEmbeddingInput joins title/body and passes short input through」、「prepareEmbeddingInput treats null body as empty」、「prepareEmbeddingInput truncates to MAX_EMBEDDING_INPUT_CHARS」、「prepareDiffEmbeddingInput inlines the file path and truncates」、「prepareCommentEmbeddingInput prefixes the author and truncates」。
- **R-2** — `src/pipeline/hash.test.ts` 「computeBodyHash pins the formula sha256(title + '\\n\\n' + body) as hex」、「computeBodyHash keeps the title/body boundary (no field-merge collision)」。`src/pipeline/embed-diff.test.ts` 「reports a fully-indexed commit as done rather than re-embedding it」。
- **R-3** — `src/pipeline/embed-doc.test.ts` 「reports a doc as failed and leaves its store record alone」、「reports a wiki page as failed and leaves its store record alone」、「writes the store record once the FTS5 row is in」。`src/fts.test.ts` 「routes diff to the trigram (code) tokenizer and everything else to nat」。`src/pipeline/index-metadata.test.ts` 「keeps the %s's vector and records it as embedded」。
- **R-4** — `src/pipeline/embed-issue.test.ts` 「writes both the dense and the sparse side, then advances the baseline」、「skips both mirrors and still advances the baseline when nothing changed」、「holds the IssueStore baseline when the sparse write fails」、「holds the IssueStore baseline when the dense write fails」、「retries on the next delivery because the baseline is still stale」、「still writes the sparse state and advances the baseline」。
- **R-5** — `src/pipeline/embedding.test.ts` の planEmbeddingBatches 群と WORKERS_AI_BATCH_CONTEXT_LIMIT 群。`src/pipeline/embed-diff.test.ts` 「still sends an ordinary commit as one call」、「splits a commit of large patches that a file count would have kept in one call」、「splits the 18-file commit shape that an estimated budget let through」、「splits the 16-file Japanese commit that a character budget let through」、「clears the 44-file commit the watermark has been held on」、「keeps each embed call paired with its own slice of files」、「loses only the failing batch when one embed call is rejected」、「skips files with no patch and reports them separately」。
- **R-6** — [定期取り込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/cron-polling.ja.md) R-6、R-7、R-11 のテスト。
- **R-7** — `src/pipeline/vector-id.test.ts` 全件（「is deterministic — same inputs produce the same ID」ほか）。
- **R-8** — `src/pipeline/index-metadata.test.ts` の「dense metadata」群と「the metadata indexes the setup creates」群。本番の Vectorize に索引が実際にあることは運用で確かめる（`wrangler vectorize list-metadata-index`）。

## 実現

- [src/pipeline/embedding.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embedding.ts) — 埋め込みの呼び出しと batch 分け
- [src/pipeline/hash.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/hash.ts) — 変更検出の hash と入力の組み立て
- [src/pipeline/vector-id.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/vector-id.ts) — vector ID
- [src/pipeline/embed-issue.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-issue.ts) — issue / PR
- [src/pipeline/embed-release.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-release.ts) — release
- [src/pipeline/embed-comment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-comment.ts) — コメントと review
- [src/pipeline/embed-doc.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-doc.ts) — 文書と Wiki
- [src/pipeline/embed-diff.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/pipeline/embed-diff.ts) — diff
- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — FTS5 への書き込み
