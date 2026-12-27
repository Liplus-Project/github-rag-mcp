# リリース成果物の版と公開

## 目的

リリースで配る MCP Bundle と npm に公開するブリッジを、受入テストで実機確認したそのもの（候補コミットの CI が作ったファイル）にする。公開のときに作り直さない。どちらの成果物の中の版も、その release tag と一致させる。npm への公開に長期の token を使わない。

## 要求

- **R-1 版の出どころ** — 公開するブリッジの版は、リリース前の PR でリポジトリに commit した版である。release tag（`v` に正規の SemVer を続けた形。build metadata の `+` は付けない）はその版と一致しなければならない。公開のときに版を書き込まない。
- **R-2 版を書き込む場所** — リリース前の PR で `node scripts/sync-release-version.mjs <tag>` を実行し、次の field だけを tag の版にそろえる: `package.json` の `version`、`package-lock.json` の `version` と `packages[""].version`、`manifest.json` の `version`、`server.json` の `version` と npm の package entry の `version`。依存の版、schema の識別子、Node の条件、npm 以外の registry entry は変えない。
- **R-3 書く前の拒否と書いた後の確認** — 不正な tag、読めない・不正な JSON、version field の欠落は、どのファイルも書く前に拒否する。書いた後に読み直し、すべてが tag の版と一致することを確かめる。`--check` は書かずに一致だけを確かめる。CI の `package` job は、`mcp-server/package.json` の版で `--check` を走らせ、4 つのファイルが一つの版を持つことを pack の前に確かめる。
- **R-4 npm の公開認証** — npm への公開は Trusted Publishing（OIDC）で行う。npm に登録された workflow のファイル名は `cd.yml` で、公開するワークフローはこの名前のまま変えない。`id-token: write` は `cd.yml` の `release` job だけに与える。公開に `NODE_AUTH_TOKEN` / `NPM_TOKEN` を渡さない。どの版も `latest` の dist-tag で公開する。tag 名に `-` を含む版（SemVer の pre-release）は、何かを作る前・公開する前に拒んで止まる。新しいプレリリースは作らず、既にあるものはそのまま残す。
- **R-5 受入で確かめた成果物で公開する** — CI（`.github/workflows/ci.yml`）の `package` job は、main への push と main へ向けた pull request で、`mcp-server/` から npm の tarball（`npm pack`、`github-rag-mcp-<版>.tgz`）と MCP Bundle（`mcpb pack`、`github-rag-mcp.mcpb`）を作り、この二つだけをワークフローの artifact `github-rag-mcp-packages-<コミットの SHA>` として残す。保存期間は main への push の run で 30 日、pull request の run で 7 日。`CI` の関門はこの job の成功も求める。
  公開は、手で始めるワークフロー（`.github/workflows/cd.yml`、workflow_dispatch）一つが `scripts/release-verified.mjs` で行い、ビルドはしない。入力は tag、受入の結果のコメント（R-6 の形、URL か id）、任意の概要で、候補コミットと SHA-256 は入力に取らずコメントから読む。ワークフローは、コメントがこのリポジトリの `acceptance` ラベルの issue の上にあり、OWNER・MEMBER・COLLABORATOR が書いたもので、判定が `passed` であり、そのコミットが issue の本文が今の候補として名指すコミットと同じであることを確かめる。次に、tag がまだ無いこと（git の tag も、下書きを含むリリースも）を確かめ、そのコミットの main への push で成功した CI の run から artifact を取り出し、ファイルが `github-rag-mcp.mcpb` と `*.tgz` の二つだけであること、名前が記録と同じであること、各 SHA-256 が記録と一致すること、tarball の名前と中の `package/package.json` が `github-rag-mcp` の tag の版であることを確かめる。最後に、そのコミットの `.github/workflows/` のどのファイルも、既定ブランチに同じ中身であることを確かめる。既定ブランチと比べてワークフローのファイルを足すか変えているコミットには、GitHub が `GITHUB_TOKEN` でのリリースの作成を許さない（[Create a release](https://docs.github.com/en/rest/releases/releases#create-a-release)）。既定ブランチにだけあるファイルでは止めない。違うファイルがあるときは、そのファイルの名前と、直し方（候補を main の新しいコミットに取り直し、実機確認をやり直す）を理由に出す。
  すべて合ったあとで、記録のコミットを対象に下書きのリリースを作り（本文は概要と自動生成のノート）、二つのファイルを付け、確かめた tarball のファイルそのものを npm に公開し、その版が npm registry に見えるまで最大約 10 分待ち（見えたらすぐ進む）、`dist.integrity` がその tarball と同じであることを確かめ、最後にリリースを Latest として公開する。tag は公開のときに記録のコミットに作られる。どの確認に失敗しても、理由を出して失敗し、作った下書きを消し、何も公開しない。この確認の後に既定ブランチへワークフローの変更がマージされ、GitHub がリリースを拒んだときも、失敗して下書きを残さない。待っても版が見えないときも、下書きを消して失敗する。このとき npm は既に受け取っていることがあり、下の再試行で続けられる。ビルドし直す道は無い。
  片方だけ公開に成功したときの再試行: npm は同じ版を出し直せないので、npm に同じ版が既にあるとき、その `dist.integrity` が確かめた tarball と同じなら npm への公開を飛ばして続け、違えば何も公開せずに失敗する。リリースの公開は最後の段なので、npm だけ公開されて失敗した run は、同じ記録でワークフローを始め直せばリリースまで進む。その間に main のワークフローのファイルが変わっていれば、その run はワークフローのファイルの確認で止まり、候補を取り直す。新しい候補の版を npm が違うバイトで既に持つときは、PR で版を上げてから候補を取る。リリースが公開済みの tag では、ワークフローは失敗する。
- **R-6 受入の記録の形** — `acceptance` issue の本文は、今の候補を一行 `candidate: <40 桁のコミットの SHA>` で持つ（この形の行は本文に一つだけ）。候補を替えるときはこの行を書き換え、前の候補の結果のコメントはスレッドに残す。候補を決めた後は、`.github/workflows/` の変更をリリースの公開まで待つ。変更をマージしたら、候補を main の新しいコミットに取り直し、実機確認をやり直す（R-5 のワークフローのファイルの確認）。実機確認は、候補コミットの main への push の CI が残した `github-rag-mcp-packages-<コミットの SHA>` のファイルで行う。合格したら、その候補について結果のコメントを一つ書く。コメントは、行頭から次の四行を一つずつ持つ（ほかの文は前後に書いてよい）。成果物のキーは `mcpb` と `npm` である。

  ```
  commit: <40 桁のコミットの SHA>
  mcpb: github-rag-mcp.mcpb <SHA-256>
  npm: github-rag-mcp-<版>.tgz <SHA-256>
  verdict: passed
  ```

  SHA-256 は 64 桁の 16 進で、前に `sha256:` を付けてもよい。R-5 のワークフローへは、このコメントの URL か id を渡す。

## 適用範囲

- このリポジトリの `.github/workflows/ci.yml` の `package` job、`.github/workflows/cd.yml`、それが走らせる `scripts/release-verified.mjs`、版をそろえる `scripts/sync-release-version.mjs`。
- リリースを作るか、いつ作るかは人の判断であり、ここでは扱わない（扱うのは、作るときに何を確かめ、何を公開するか）。Worker のデプロイは対象外。
- OIDC での実際の公開は、許可された release で公開が成功するまで検証されない。workflow の検証、package の dry-run、通常の CI は OIDC を検証しない。

## 合格条件

- **R-1** — 版を書き込む段が `cd.yml` に無い。tag と tarball の中の版が違えば R-5 のワークフローは何も公開しない。
- **R-2** — 複数の版の tag で 4 ファイルの対象 field がそろい、対象外の field が変わらない。同じ tag での再実行は何も書かない。
- **R-3** — 不正な tag と各種の壊れた入力で、どのファイルも変わらずに失敗する。CI の `--check` は、コミットの版と違う tag では書かずに失敗する。
- **R-4** — `cd.yml` に長期の npm token が無く、`id-token: write` を持つ。実際の OIDC での公開は運用（許可された release での公開で観測する）。
- **R-5** — 今の候補の結果のコメントが CI の artifact と一致するとき、下書き・添付・npm・公開の順に進み、リリースには CI の二つのファイルが付き、npm には同じ tarball が載り、tag はそのコミットを指す。コメントが無い、`acceptance` の issue に無い、member 以外が書いた、今の候補と違う、run が無い、artifact が無いか期限切れ、ファイルが足りないか余る、名前・SHA-256・版が合わない、ワークフローのファイルが既定ブランチと比べて足されているか変わっている、tag が既にある、npm に違う中身の同じ版がある、npm の公開に失敗した、のどれでも、リリースは公開されず、作った下書きは残らない。ワークフローにビルドの段は無く、コミットと SHA-256 を入力に取らない。
- **R-6** — 合格した候補の結果のコメントに `commit:`・`mcpb:`・`npm:`・`verdict: passed` の行が一つずつある。

## 確認方法

CI テストは `node --test scripts/sync-release-version.test.mjs` と `node --test scripts/release-verified.test.mjs` で実行する（`.github/workflows/ci.yml`）。`release-verified.test.mjs` は偽の `gh`・`npm`・npm registry で走り、GitHub にも npm にもリクエストを出さない。ワークフローの形は `ci.yml`・`cd.yml` の書き方を読んで照合する。テスト名中の `${tag}` は 4 つの版（`v0.12.0`、`v1.2.3-rc.1`、`v2.0.0+build.007`、`v3.4.5-beta.0+ci.9`）、`${fault}` は 5 種類の壊れた入力（npm entry なし、lock root なし、version なし、不正な JSON、ファイルなし）に展開される。

- **R-1** — `scripts/release-verified.test.mjs`「release-packaging R-5: cd.yml is started by hand, builds nothing and runs the verified release script」（`sync-release-version` を走らせない）、「release-packaging R-5: the artifact files are matched by name, SHA-256 and packed version」。
- **R-2** — `scripts/sync-release-version.test.mjs`「synchronizes ${tag}, preserves unrelated metadata and replays without writes」。
- **R-3** — `scripts/sync-release-version.test.mjs`「rejects invalid release tags before writing metadata」、「rejects ${fault} before modifying any metadata」、「CI command resolves the default directory and checks the committed version without writing」。
- **R-4** — `scripts/release-verified.test.mjs`「release-packaging R-5: cd.yml is started by hand, builds nothing and runs the verified release script」、「release-packaging R-4: a SemVer pre-release tag is refused before anything is created or published」。OIDC での実際の公開は、リリースを出さないと走らないので運用。`cd.yml` の実行ログと npm registry の版で観測できる。
- **R-5** — `scripts/release-verified.test.mjs` の「release-packaging R-5:」で始まる各テスト（一致したときの順番、pre-release、npm への再公開の扱い、npm に版が見えるまでの待ち、ワークフローのファイルの既定ブランチとの照合、各失敗で公開も npm への公開もせず下書きを消すこと、下書きの後始末、CI の `package` job の形）。本物の GitHub と npm の上で公開されることは運用（リリースを作らないと走らない。最初のリリースで確かめる）。
- **R-6** — `scripts/release-verified.test.mjs`「release-packaging R-6: the record format is commit, mcpb, npm and verdict lines」、「release-packaging R-5 / R-6: the record, the issue and the candidate are checked before anything is made」（行が欠ける・二つある・判定が `passed` でない・候補が違う、で失敗する）。各リリースの `acceptance` issue がこの形で書かれていることは運用（issue の記録であり、テストから読まない。形が違えば R-5 のワークフローが止まる）。

## 実現

- [.github/workflows/ci.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/ci.yml) — `package` job（版の確認、pack、artifact）と関門の `CI`
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/cd.yml) — 手で始める公開のワークフロー
- [scripts/release-verified.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/release-verified.mjs) — 記録の照合、CI の artifact の取り出し、SHA-256 と版の照合、ワークフローのファイルの照合、下書き・添付・npm・公開
- [scripts/sync-release-version.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/sync-release-version.mjs) — 版の検証と同期
- [mcp-server/package.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/package.json)、[mcp-server/manifest.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/manifest.json)、[mcp-server/server.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server.json) — 版を持つ metadata
