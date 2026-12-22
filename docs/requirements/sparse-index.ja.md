# 全文索引（sparse、D1 FTS5）

## 目的

コード識別子・SHA・固有名詞・日本語の句のように、意味のベクトルでは取りこぼす語の一致を、BM25 の全文索引で拾えるようにする。

## 要求

- **R-1 2 つの tokenizer** — `search_docs` の各行は種類に応じてどちらか一方の FTS5 表にだけ入る。diff は trigram の表に生の本文で、それ以外（issue・PR・release・文書・Wiki・コメント・review）は porter + unicode61 の表に分かち書き済みの本文で入る。行の更新・削除はその行が入っている表にだけ届き、反対側の表を壊さない。
- **R-2 日本語の分かち書き** — 仮名・漢字を 1 文字でも含むテキストは、索引する側と検索する側の両方で同じ分かち書き（`Intl.Segmenter`）を通す。CJK を含まないテキストは変えずに通す。生の本文は別に保持し、再順位付けの入力と trigram 索引に使う。
- **R-3 クエリの組み立て** — 自然言語側は分かち書きしたクエリから、trigram 側は生のクエリから、それぞれ別の `MATCH` 文字列を組む。各トークンを二重引用符で囲み、中の `"` は 2 つ重ねる。空白だけのクエリでは `MATCH` を発行しない。
- **R-4 2 段の一致** — 自然言語側は、全トークンを要求する strict と、どれか 1 つを含めばよい relaxed の 2 本を 1 つの問い合わせで引き、strict の結果を必ず先に並べる。同じ行が両方に出たら良い方を残してから件数で切る。trigram 側は strict だけを引く。
- **R-5 絞り込み** — repo・種類・state・milestone・文書の path prefix は SQL の条件として検索の前に絞り込む。repo はフルスラッグの完全一致。
- **R-6 順位** — BM25 の値（小さいほど良い）で並べ、融合では順位に変換して使う（[検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-3）。
- **R-7 既存行の再分かち書き** — `POST /admin/backfill-fts-segments` は、分かち書きされていない既存行を rowid の cursor でまとめて分かち書きし直す。分かち書き済みの行は書かずに飛ばし、途中で止めても先頭から再実行できる。

## 適用範囲

- D1 データベースにマイグレーション（`migrations/`）を適用したデプロイ。D1 は独自の tokenizer を読み込めないため、分かち書きは Worker 側で行う。
- 分かち書きの誤り（カタカナ語の切り方など）は索引とクエリが同じ誤りを通るため、再現率は落とさず精度だけを下げうる。

## 合格条件

- **R-1** — diff 行が識別子の部分文字列で一致する。片方の表の行を更新・削除した後も、もう片方の表の検索が正しく動く。同じ vector ID を書き直すと FTS5 の内容が置き換わり、削除した行は一致しない。
  - 失敗時: 壊れた旧世代の表を読まずに、現行世代の表を種類ごとに作り直せる。
- **R-2** — 日本語の句のクエリが sparse 側で候補を返す。英語のテキストは分かち書き前とバイト単位で同じ。分かち書き済みのテキストをもう一度通しても変わらない。検索結果の本文は分かち書き前の生の本文。
- **R-3** — 引用符を含むトークン、空白だけの入力が正しく扱われる。
- **R-4** — 日本語・英語とも、短い・中くらい・長いクエリのどれでも sparse 側の一致が残る。短いクエリでは全トークン一致の行が部分一致より上に来る。共通の語が助詞だけの文書は、本当に一致する文書より下に来る。どの長さでも共通のトークンを持たない文書は返らない。
- **R-5** — repo・種類・path prefix の条件で候補が絞られ、`wiki_doc` の指定で絞らない場合の結果は変わらない。
- **R-6** — 自然言語側・trigram 側とも、BM25 の値が小さい行（検索語を多く含む行）から順に返り、件数で切ると最も小さい行が残る。順位への変換は [検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-3。
- **R-7** — 未分かち書きの行がまとめて分かち書きされ、2 回目の実行は何も書かない。範囲が空なら走査終了を報告する。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/fts.workers.test.ts` 「indexes a diff row (code tokenizer) and matches an identifier substring」、「re-upserting the same vector_id re-syncs the FTS mirror (ON CONFLICT + update trigger)」、「removes the row and its FTS mirror (no orphan hit)」、「keeps the opposite tokenizer healthy across updates and deletes」、「backfills healthy current-generation indexes without reading the corrupt v1 indexes」、「survives index -> update -> delete without corrupting the nat index」。
- **R-2** — `src/segment.test.ts` 全件。`src/fts.workers.test.ts` 「returns sparse candidates for the #180 reproduction phrase」、「still matches a single Japanese word」、「returns the RAW content, not the segmented form (reranker input)」、「matches an English term inside a mixed-language document」、「keeps English phrase matching intact (no regression)」。
- **R-3** — `src/fts.test.ts` の escapeFtsQuery 群。`src/fts.workers.test.ts` 「tolerates punctuation in the query (token-less phrases)」、「returns [] for an empty / whitespace query (no MATCH)」。
- **R-4** — `src/fts.workers.test.ts` 「ranks a real match above a document sharing only a particle (#186 relaxed tier)」、「keeps sparse hits at short / medium / long Japanese query lengths」、「keeps sparse hits at short / medium / long English query lengths」、「still returns nothing when the query shares no token at any length」、「keeps the strict (all-token) hit ahead of partial matches on a short query」、「deduplicates across tiers and still respects topK」、「does not match a Japanese phrase that shares no token」。
- **R-5** — `src/fts.workers.test.ts` 「filters by repo」、「filters by type within a repo」、「narrows to wiki_doc without changing the unfiltered set」、「pre-filters doc candidates by repository-relative path prefix」、「matches the full slug exactly (no prefix or suffix match)」。
- **R-6** — `src/fts.workers.test.ts` 「returns the row with the lowest bm25() value first for type issue」、同じく「… for type diff」。
- **R-7** — `src/fts.workers.test.ts` 「re-segments migration-seeded rows in batches, resumably and idempotently」、「reports an exhausted scan on an empty range」。

## 実現

- [src/fts.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/fts.ts) — FTS5 の読み書き、クエリの組み立て、2 段の一致
- [src/segment.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/segment.ts) — 分かち書き
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/admin/backfill-fts-segments`
- [migrations/0005_fts5_tokenizer_isolation.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0005_fts5_tokenizer_isolation.sql) — tokenizer ごとの表の分離
- [migrations/0006_fts5_segmented_nat_index.sql](https://github.com/Liplus-Project/github-rag-mcp/blob/main/migrations/0006_fts5_segmented_nat_index.sql) — 分かち書き済み本文の列
