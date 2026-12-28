# 検索 feedback memory

## 目的

エージェントが検索の履歴を読み返し、どの資料を選び・確かめ・使ったかを記録し、実際に役立った関係の経路だけを強め、誤りだったと分かった強化を取り消せるようにする。キーワード検索の順位は変えない。

契約の詳細（上限値、ID と版、冪等性、エラー、移行）は [非公開の検索 feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/2-feedback-memory.ja.md) に定める。

## 要求

- **R-1 trace の保存** — 成功した `search`（search mode・スキャン・本文の取得・0 件）は、UTC の trace を保存してから `trace_id` と `feedback_available: true` を返す。各資料（`same_entity.others` を含む）に `source_id`、`provenance`、現在の `activation` を付ける。会話・資料の本文やタイトル・credential は保存しない。`cited_results` の要素は trace の資料に含めない（[関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md) R-9）。
- **R-2 利用者ごとの分離** — 記録の持ち主は、検証済みの OAuth props にある GitHub の数値ユーザー ID でサーバーが決める。同じ利用者のクライアント間で共有し、他の利用者の trace・confirmation には `unknown_trace` / `unknown_confirmation` を返す。
- **R-3 履歴の読み出し** — `memory_history` は新しい trace から一覧を返し、`trace_id` を渡すとその trace の資料・利用段階・現在の activation・検索設定・記録の履歴を返す。どちらもページ単位で、全履歴を一度に読む手段は無い。
- **R-4 利用段階の記録** — `record_source_use` は `selected` → `validated` → `used` の順に段階を記録する。1 回の呼び出しの全項目を 1 つの transaction で確かめ、1 つでも拒否なら何も残さない。同じ key・同じ内容の再送は同じ receipt を返し、同じ key で内容が違えば `idempotency_conflict` を返す。検索しただけでは `used` にならない。
- **R-5 activation** — 半減期 3600 秒で減衰する。成功した trace ごとに返した資料の `retrieved` に 0.1、段階ごとに `usage` に 0.2 / 0.5 / 1.0 を加える。各 channel の上限は 10、合計の上限は 20。
- **R-6 関係の強化** — `record_outcome` の `confirmed` は、同じ trace で `used` まで記録した資料について、検索時に実際に辿った 1〜2 本のエッジだけを、独立した trace ごとに 1 本あたり 0.25 強める（上限 5）。同じ trace は同じエッジに 1 度しか寄与しない。起点から終点への近道や、キーワードだけで届いた資料のエッジは作らない。
- **R-7 経路の検証** — エッジを強められるのは、辿った両端の索引済みの node がエッジの両端と一致するときだけ。`mention` は両方がエッジの repository の Wiki ページで slug が一致すること、関係ラベルのエッジは両方が issue / PR で `owner/repo#n` が一致し、起点側がエッジの repository にあること（相手は別 repository でもよい）。1 本でも確かめられない経路は丸ごと強化から外す。
- **R-8 取り消し** — `corrected` / `rolled_back` は同じ trace の `confirmation_id` を 1 つ指定し、その receipt が加えた分（いまの減衰後の値）だけを取り消す。他の trace の寄与は残す。
- **R-9 学習の反映** — `use_memory: true` は関係グラフの候補を、同じ hop の中でだけ、減衰後の経路の強さの合計の降順に並べ替える。キーワードの順位・score は変えない。スキャンと本文の取得では無視する。
- **R-10 記録できないとき** — 取得の一部失敗や保存の失敗では検索結果を返すが、`trace_id` を発行せず、`memory_unavailable: true`、`feedback_available: false`、`memory_error`（`retrieval_incomplete` / `memory_save_failed`）を返す。識別や版が解決できない資料はその資料だけ記録から外して理由を示し（`memory_recording`）、全資料が解決できなければ `all_sources_unresolved` を返して trace を作らない。本当の 0 件は空の trace として保存する。

## 適用範囲

- サインイン済みの利用者の MCP 呼び出し（[MCP 提供面](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/mcp-surface.ja.md)、[組織メンバーに限ったサインイン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/org-membership.ja.md)）。
- 関係の強化は [関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md) のエッジに対してだけ働く。
- 記録は Durable Object の SQLite に保存し、自動の削除は行わない。

## 合格条件

- **R-1** — 0 件・スキャン・本文の取得の各成功で trace が保存され、資料に `source_id` が付く。保存された内容に本文や credential が無い。
- **R-2** — 同じ利用者の別クライアントが同じ receipt を共有し、別の利用者からは見えない。
- **R-3** — 一覧と詳細がページ単位で返る。
- **R-4** — 段階の飛ばし・順序違反を含む呼び出しは全体が取り消される。同じ key の再送は activation を増やさず、内容の違う再送は衝突になる。並行した呼び出しは直列に処理される。
- **R-5** — 半減期の後に値が半分になり、上限を超えない。時計が戻っても値が増えない。2 つの channel は独立に動く。
- **R-6** — 2 本のエッジを持つ経路の `confirmed` で各エッジが 0.25 強まり、同じ trace の再確認・重複は加算されない。キーワードだけの資料・0 hop にはエッジができない。上限で切られた寄与は取り消しでも適用分だけが戻る。
- **R-7** — 5 つの関係ラベルの確かめられたエッジは両方向で残り、別 repository へのエッジと、それを通る 2 hop の経路も残る。1 本だけ確かめられた経路は丸ごと外れる。Wiki の言及エッジも残る。
- **R-8** — 1 つ目の寄与を取り消した後も 2 つ目の寄与が残る。
- **R-9** — 強化前（強さ 0）の並びは `use_memory: false` と同じ。強化した候補は、従来の出力枠の外にあっても上限付きの候補群に入る。
- **R-10** — 保存の失敗で trace と activation の両方が残らない。スキャンの取得元の 1 つが失敗したとき、結果は返り trace は保存されない。識別が欠けた資料だけが外れ、他の資料は記録される。

## 確認方法

CI テストはルートの `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `src/memory.workers.test.ts` 「persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata」。`src/memory-e2e.workers.test.ts` 「source handles use canonical kind identity/version across all modes; optional fields never alter them」。
- **R-2** — `src/memory.workers.test.ts` 「persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata」、「concurrent requests serialize and share same-principal receipts across clients」。
- **R-3** — `src/memory.workers.test.ts` 「persists UTC zero-hit/scan/fetch traces, bounded pages, isolation and safe metadata」。
- **R-4** — `src/memory.workers.test.ts` 「stage order, atomic batch rollback, exact retries, conflicts and replay never add activation」、「concurrent requests serialize and share same-principal receipts across clients」。
- **R-5** — `src/memory.workers.test.ts` 「half-life, caps, backwards clock and independent activation channels」。
- **R-6** — `src/memory.workers.test.ts` 「real two-edge saved path, independent confirmation, duplicates, precise interleaved correction and audit」、「never creates lexical/zero-hop edges; capped credit reverses only its applied delta」。`src/memory-e2e.workers.test.ts` 「search -> explicit used -> confirmed two-hop path -> corrected; source versions survive vector migration」。
- **R-7** — `src/memory-api.test.ts` 「keeps a verified %s edge in both traversal directions」（5 つの関係ラベル）、「keeps a cross-repository edge, and a two-hop path through it」、「excludes the whole path when only one of its edges is verified」、「still keeps a wiki mention edge」。`src/memory-e2e.workers.test.ts` 「excludes unresolved graph intermediates and their paths but preserves safe credits and reversal」。
- **R-8** — `src/memory.workers.test.ts` 「real two-edge saved path, independent confirmation, duplicates, precise interleaved correction and audit」。
- **R-9** — `src/memory-e2e.workers.test.ts` 「learned same-hop candidate outside old output cap enters bounded pool; initial/default axes match」。
- **R-10** — `src/memory.workers.test.ts` 「save failures roll back trace and activation together」。`src/memory-e2e.workers.test.ts` 「memory failure emits no fabricated trace and input errors do not save a successful trace」、「one failed scan surface returns retrieval but never saves a partial success trace」、「preserves mixed fetch rows and saves only resolved sources with durable partial status」、「keeps valid folded rows when a same_entity member lacks canonical identity」。`src/memory-api.test.ts` 「handles mixed axes and folded members independently, including invalid live versions」、「does not classify an unexpected processing exception as an excluded source」。

## 実現

- [src/memory.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory.ts) — trace・段階・activation・強化・取り消しの保存
- [src/memory-api.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-api.ts) — 検索結果からの資料の識別と経路の検証
- [src/memory-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-contract.ts) — ツールの契約
- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — ツールの登録と `use_memory`
