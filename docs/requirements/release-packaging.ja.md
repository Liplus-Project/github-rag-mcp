# リリース成果物の版の一致

## 目的

GitHub Release を発行したとき、npm に公開するブリッジと Release に添付する MCP Bundle の中の版が、どちらもその release tag と一致するようにする。npm への公開に長期の token を使わない。

## 要求

- **R-1 版の出どころ** — 公開するブリッジの版は GitHub Release の tag（`v` に正規の SemVer を続けた形）から作る。リポジトリに commit された版は仮置きとする。
- **R-2 同期する場所** — CD の 2 つの packaging job（MCP Bundle と npm 公開）は、pack・publish の前に同じコマンド（`node ../scripts/sync-release-version.mjs "$TAG_NAME"`）を `mcp-server/` で実行し、次の field だけを tag の版にそろえる: `package.json` の `version`、`package-lock.json` の `version` と `packages[""].version`、`manifest.json` の `version`、`server.json` の `version` と npm の package entry の `version`。依存の版、schema の識別子、Node の条件、npm 以外の registry entry は変えない。
- **R-3 書く前の拒否と書いた後の確認** — 不正な tag、読めない・不正な JSON、version field の欠落は、どのファイルも書く前に拒否する。書いた後に読み直し、すべてが tag の版と一致することを確かめる。どの失敗でも pack・publish の前に job を止める。`--check` は書かずに一致だけを確かめる。
- **R-4 npm の公開認証** — npm への公開は Trusted Publishing（OIDC）で行い、`contents: read` と `id-token: write` は npm 公開の job だけに与える。公開に `NODE_AUTH_TOKEN` / `NPM_TOKEN` を渡さない。tag 名に `-` を含む版（SemVer の pre-release）は `next`、それ以外は `latest` の dist-tag で公開する。

## 適用範囲

- `.github/workflows/cd.yml` が release の `published` で動くとき。この同期は tag の作成、Worker のデプロイ、npm の公開そのものは行わない。
- OIDC での実際の公開は、許可された release で公開が成功するまで検証されない。workflow の検証、package の dry-run、通常の CI は OIDC を検証しない。

## 合格条件

- **R-1** — 未（CD の実行で観測する）。
- **R-2** — 複数の版の tag で 4 ファイルの対象 field がそろい、対象外の field が変わらない。同じ tag での再実行は何も書かない。CD の 2 つの job が pack・publish より前に同じ相対コマンドを実行する。
- **R-3** — 不正な tag と各種の壊れた入力で、どのファイルも変わらずに失敗する。
- **R-4** — 未（許可された release での公開で観測する）。

## 確認方法

CI テストは `node --test scripts/sync-release-version.test.mjs` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${tag}` は 4 つの版（`v0.12.0`、`v1.2.3-rc.1`、`v2.0.0+build.007`、`v3.4.5-beta.0+ci.9`）、`${fault}` は 5 種類の壊れた入力（npm entry なし、lock root なし、version なし、不正な JSON、ファイルなし）に展開される。

- **R-1** — 未。
- **R-2** — `scripts/sync-release-version.test.mjs` 「synchronizes ${tag}, preserves unrelated metadata and replays without writes」、「CD relative command resolves default directory and both jobs run it before output」。
- **R-3** — `scripts/sync-release-version.test.mjs` 「rejects invalid release tags before writing metadata」、「rejects ${fault} before modifying any metadata」。
- **R-4** — 未。運用では release の CD の実行ログと npm registry の版で観測できる。

## 実現

- [scripts/sync-release-version.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/sync-release-version.mjs) — 版の検証と同期
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/cd.yml) — packaging と公開の job
- [mcp-server/package.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/package.json)、[mcp-server/manifest.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/manifest.json)、[mcp-server/server.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server.json) — 同期する metadata
