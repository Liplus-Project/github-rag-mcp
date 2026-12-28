# MCP 提供面（プロトコル版とツール契約）

## 目的

AI エージェントがローカルブリッジを通して Worker の MCP ツールを呼び、索引済みの GitHub の状態を取り出せるようにする。

## 要求

- **R-1 単一のプロトコル版** — Worker は MCP プロトコル版 `2026-07-28` だけを提供する。この版が求めるリクエスト毎の `_meta`（プロトコル版とクライアント capability）を欠くリクエストには、2025 系の `initialize` を含め、提供する版を名指しした unsupported-protocol-version エラーを返す。旧版向けの互換経路で応答しない。
- **R-2 セッションを持たない** — 各リクエストはそのリクエストのために組み立てたサーバーが処理する。`mcp-session-id` は発行しない。利用者の同一性は、処理中のリクエストが持つ OAuth props から取る。
- **R-3 公開するツール** — `search`、`memory_history`、`record_source_use`、`record_outcome` の 4 つを公開し、それ以外は公開しない。
- **R-4 ツール契約の正本** — 入出力 schema・既定値・上限・説明・annotation は Worker の契約が正本である。ブリッジはそこから生成した JSON を同梱し、その JSON で `tools/list` に答える。`tools/list` に認証や通信は要らない。同梱 JSON と Worker が実際に配信する契約は、入れ子の schema まで一致する。
- **R-5 ブリッジの版固定** — ブリッジは版を交渉せず、`2026-07-28` に固定して Worker と話す。接続は POST だけで行い、`initialize` を送らない。
- **R-6 サーバー説明文は「いつ探すか」から始める** — クライアントのセッションが毎回読むサーバー説明文（instructions）は、探しに行く場面から始める。なぜそう決めた・そう作ったのかを聞かれたとき、決着済みの話題や設計の選択を見直すとき、既存の決まりに異議が出たり変更が提案されたとき、issue を ready にする前（似た issue と過去の判断）、過去の事実を記憶だけで言い切る前。利用記録の手順（trace、`memory_recording`、`record_source_use` の段階、`record_outcome`、idempotency）は各ツールの説明文（`search` と `record_*`）が持ち、サーバー説明文には置かず、利用を記録するよう求める文も入れない。ブリッジも同じ説明文をクライアントに出す。

## 適用範囲

- Worker へ npx ブリッジ（`mcp-server/`）経由でつなぐ MCP クライアント。ブリッジの配布物が宣言するトランスポートは stdio だけで、第三者クライアントが Worker と直接版を交渉することはない。
- ブリッジがクライアント（Claude Desktop など）に向ける面は 2025 系のままで、この要求の対象外。
- 版を固定した古いブリッジは R-1 によって使えなくなる。

## 合格条件

- **R-1** — `_meta` を持たないリクエストと 2025 系の `initialize` に、`2026-07-28` を名指ししたエラーが返り、ツールは実行されない。
- **R-2** — ブリッジと Worker のやり取りのどのリクエストにも `mcp-session-id` が無く、セッション確立なしにツールが呼べる。
- **R-3** — `tools/list` の結果がちょうど 4 ツールである。
- **R-4** — 同梱 JSON の入出力 schema・説明が Worker の契約と一致し、Worker が実際に配信する schema・annotation とも一致する。不一致があれば CI が失敗する。保存された token の無い環境で起動したブリッジが、どこにも接続せず、ブラウザーも開かずに、同梱の契約どおりの `tools/list` を返す。
  - 失敗時: 契約を変えて JSON を再生成しなかった場合、CI の schema drift 検査が落ちる。
- **R-5** — ブリッジが送るリクエストはすべて POST で、最初が `server/discover`、`initialize` を含まず、どれも `_meta` に `2026-07-28` を持つ。
- **R-6** — Worker が出す説明文は探しに行く場面から始まり、記録手順の語（`idempotency_key`、`record_source_use`、`record_outcome`、`memory_unavailable`）を含まない。`search` の説明文は Worker でもブリッジでも記録手順から始まる。配布 JSON は両方の文を Worker の契約と同じ内容で持つ。

## 確認方法

CI テストはルートの `npm test`（`*.workers.test.ts` 以外は vitest、`*.workers.test.ts` は workers 構成の vitest）と、`mcp-server/` の `npm test`（`node --test`）で実行する。schema drift は `node scripts/check-schema-drift.mjs` が見る（`.github/workflows/ci.yml`）。

- **R-1** — `src/mcp-stateless-contract.test.ts` 「rejects the pre-flip bridge instead of serving it a compatibility lane」。
- **R-2** — `src/mcp-stateless-contract.test.ts` 「serves the bridge's pinned client without a session handshake」。
- **R-3** — `src/mcp-stateless-contract.test.ts` 「serves the bridge's pinned client without a session handshake」（ツール名の一覧）。
- **R-4** — `src/memory-contract.test.ts` 「mirrors exact nested input/output schemas and descriptions」、「serves all schemas, instructions and truthful annotations over the real protocol」（`scripts/check-schema-drift.mjs` が CI で実行する）。`mcp-server/test/tools-list-offline.test.js` 「the shipped bridge answers tools/list without credentials or network」。
- **R-5** — `src/mcp-stateless-contract.test.ts` 「serves the bridge's pinned client without a session handshake」。
- **R-6** — `src/memory-contract.test.ts` 「leads the server instructions with when to search, leaving the recording protocol to the tool descriptions」、「serves all schemas, instructions and truthful annotations over the real protocol」、「mirrors exact nested input/output schemas and descriptions」。

## 実現

- [src/mcp.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/mcp.ts) — MCP サーバーとツール登録
- [src/index.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/index.ts) — `/mcp` の振り分け
- [src/search-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/search-contract.ts) — `search` の入出力契約
- [src/memory-contract.ts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/src/memory-contract.ts) — feedback memory ツールの契約
- [scripts/generate-tool-contracts.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/generate-tool-contracts.mjs) — 同梱 JSON の生成
- [scripts/check-schema-drift.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/check-schema-drift.mjs) — 契約の一致検査
- [mcp-server/server/remote-client.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/remote-client.js) — ブリッジから Worker への接続
- [mcp-server/server/tools.js](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server/tools.js) — ブリッジのツール一覧
