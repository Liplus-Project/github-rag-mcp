# 再順位付け（cross-encoder rerank）

## 目的

融合で集めた候補を、クエリと本文の組で読み直して並べ替え、上位の精度を上げる。再順位付けが動かないときも検索そのものは失敗させない。

## 要求

- **R-1 既定で有効** — `rerank` は既定 `true` で、融合と絞り込みの後の候補（最大 50 件）を `@cf/baai/bge-reranker-base` で採点し、採点の降順に並べる。`false` のときは呼び出さず、融合の順を保つ。
- **R-2 入力の長さ** — 1 組の入力はクエリを 200 文字まで、クエリと本文の合計を 1700 文字までに切る。
- **R-3 本文の供給** — sparse で当たった候補は索引の本文をそのまま使う。dense だけで当たった候補の本文は、D1 の `search_docs` から 1 回のまとめた問い合わせで補う。補う問い合わせが失敗しても、得られている本文だけで検索を続ける。
- **R-4 空の本文** — 本文が空の候補はモデルへの入力から外す。残りが 1 件以下なら、モデルを呼ばずに融合の順で返し、`rerank_applied: false` とする。外した候補も結果からは消さない。
- **R-5 diff の入力** — 保存本文が取り込み上限（8000 文字）未満で、`commit message`・`file path`・`patch` の境目が一意に特定でき、patch が完全な unified-diff の hunk header で始まる diff は、path 全体、commit message の先頭行（最大 120 文字）、patch の先頭の順で入力にする。path・先頭行・区切りの合計は本文枠の半分以下にし、残りを patch に充てる。条件を満たさない diff と diff 以外は、本文の先頭を切った入力に戻す。sparse 由来と D1 補完由来で同じ入力になる。保存された本文は変えない。
- **R-6 適用の報告** — 1 件以上に採点が付いたときだけ `rerank_applied: true` とする。モデルの呼び出し失敗、想定外の応答、採点 0 件のときは、融合の順を保って `rerank_applied: false` を返し、検索は成功させる。`rerank_applied: true` なら `rerank_score` が null でない結果が 1 件以上ある。

## 適用範囲

- search mode の `search`（[検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-5）。`sort` が `updated_desc` か `created_desc` のとき、絞り込み後の候補が 1 件以下のとき、時系列スキャンと本文の取得では動かない。
- モデルは英語を主にしたもので、日本語の候補では順位の質が下がりうる。本文の補完はモデルを動かすためのもので、多言語対応にするものではない。
- Workers AI Free の 1 日 10,000 neurons の範囲で使う。

## 合格条件

- **R-1** — 本文のある候補すべてが 1 回ずつ採点され、`rerank: false` ではモデルが呼ばれない。
- **R-2** — 短い組は変わらず、長い組はクエリを 200 文字、本文を残りの長さに切られる。
- **R-3** — sparse で一致しなかった行の本文が得られ、多数の ID が 1 回の問い合わせで読まれる。知らない ID は例外にならずに抜ける。
- **R-4** — 全候補の本文が空なら、モデルを呼ばずに空の採点結果（未適用）になる。本文のある候補が 1 件のときも同じで、その候補が融合の順で最下位でも、検索は融合の順を返す。空の候補を外しても、残りの候補の ID はずれない。
- **R-5** — クエリの長さ（0・42・500 文字）にかかわらず patch に枠が残る。短い patch は全部入り、長い先頭行は切られる。境目が確かめられない diff・diff 以外・取り込み上限に達した本文は先頭を切った入力になる。sparse 由来と D1 補完由来で同じ入力になり、保存されたバイトは変わらない。
- **R-6** — モデルの例外・想定外の応答では採点結果が null になり、融合の順が保たれる。空の採点結果は未適用として扱う。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/rerank.test.ts` 「scores every candidate once content is supplied, and reports applied」。`src/hybrid-search.workers.test.ts` 「scores the candidates and sorts by that score when rerank is omitted」、同じく「… is true」、「does not call the model and keeps the fusion order when rerank is false」。
- **R-2** — `src/rerank.test.ts` 「leaves short pairs untouched」、「truncates the query to its own budget and the content to the remainder」。
- **R-3** — `src/graph.workers.test.ts` 「returns content for a row that no FTS5 query would have matched」、「fetches many vector IDs in one batched query (no per-candidate fan-out)」、「omits unknown vector IDs instead of throwing, so backfill degrades partially」、「returns an empty map for an empty id list without issuing a query」。`src/hybrid-search.workers.test.ts` 「goes on with the content it has when the content backfill fails」。
- **R-4** — `src/rerank.test.ts` 「returns [] and skips the AI call when every candidate has empty content」、「returns [] for an empty candidate list without calling the AI binding」、「returns [] without an AI call when only one candidate has content」、「excludes empty-content rows from the AI payload but still scores the rest」、「preserves IDs when blank candidates are removed before preparing diffs」。`src/hybrid-search.workers.test.ts` 「keeps the fusion order and reports rerank as not applied」。
- **R-5** — `src/rerank.test.ts` 「reserves patch space using a query of %i characters」（0 / 42 / 500）、「keeps all of a short real patch and caps a long headline」、「uses raw bounded prefixes for unverifiable boundaries and non-diff candidates」、「falls back at the ingestion cap even when only a quoted path/hunk survived」、「preserves the headline at the path budget boundary and retains the candidate cap」。`src/diff-rerank.workers.test.ts` 「sends the same verified path/patch from sparse and dense backfill without rewriting stored bytes」。
- **R-6** — `src/rerank.test.ts` 「treats null (call error / malformed response) as not applied」、「treats an empty array as NOT applied (the #172 defect)」、「treats a non-empty result set as applied」、「returns null (not []) when the AI call throws, so the caller keeps fusion order」、「returns null on an unexpected response shape」。

## 実現

- [src/rerank.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/rerank.ts) — 入力の組み立て、モデル呼び出し、適用の判定
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — 本文の補完と結果への反映
- [src/graph.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/graph.ts) — `search_docs` からの本文のまとめ読み
