# github-rag-mcp インストールガイド

言語: [English](installation.md) | 日本語

このガイドは [docs/guides/installation.ja.md](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md) へ移した。手順はここには置かない。

見出しごとの移し先：

- [Prerequisites](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#prerequisites)
- [1. Clone と dependency install](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#1-clone-と-dependency-install)
- [2. Cloudflare に login](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#2-cloudflare-に-login)
- [3. Cloudflare resource を作成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#3-cloudflare-resource-を作成)
  - [3.1 Vectorize index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#31-vectorize-index)
  - [3.2 Metadata index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#32-metadata-index)
  - [3.3 KV namespace](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#33-kv-namespace)
  - [3.4 D1 database（hybrid retrieval の FTS5 sparse 側）](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#34-d1-databasehybrid-retrieval-の-fts5-sparse-側)
- [4. GitHub App を作成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#4-github-app-を作成)
- [5. Secret を設定](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#5-secret-を設定)
  - [Worker の GitHub 読み取り用の GitHub App](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#worker-の-github-読み取り用の-github-app)
  - [サインインできる利用者](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#サインインできる利用者)
- [6. Variable を設定](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#6-variable-を設定)
- [7. Worker を deploy](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#7-worker-を-deploy)
- [8. Deploy 後の確認](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#8-deploy-後の確認)
- [9. 後から metadata filtering を有効化した場合の再 index](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#9-後から-metadata-filtering-を有効化した場合の再-index)
  - [repository の名前が変わったとき](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#repository-の名前が変わったとき)
- [10. commit diff の欠損期間を再走査する（gap backfill）](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#10-commit-diff-の欠損期間を再走査するgap-backfill)
- [11. migration 0006 適用後に full-text index を再分かち書きする](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#11-migration-0006-適用後に-full-text-index-を再分かち書きする)
- [12. cron を待たずに wiki を索引する](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#12-cron-を待たずに-wiki-を索引する)
- [13. 移行前の doc ベクトルを掃除する（一回性）](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#13-移行前の-doc-ベクトルを掃除する一回性)
- [14. close 済みなのに `open` のまま残っている索引行を揃える](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#14-close-済みなのに-open-のまま残っている索引行を揃える)
- [15. 索引に一度も載らなかった issue / pull request を取り込む](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#15-索引に一度も載らなかった-issue--pull-request-を取り込む)
- [Versioning and published artifacts](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#versioning-and-published-artifacts)
  - [CI が作るパッケージ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#ci-が作るパッケージ)
  - [リリースの公開](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#リリースの公開)
  - [npm 公開認証](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#npm-公開認証)
- [Troubleshooting](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#troubleshooting)
  - [`GITHUB_TOKEN not configured`](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#github_token-not-configured)
  - [`GitHub App installation token unavailable`](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#github-app-installation-token-unavailable)
  - [`POLL_REPOS not configured`](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#poll_repos-not-configured)
  - [GitHub API 401 / 403](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#github-api-401--403)
  - [組織メンバーシップでサインインや refresh が拒否される](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#組織メンバーシップでサインインや-refresh-が拒否される)
  - [OAuth callback fails](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#oauth-callback-fails)
  - [Webhook verification fails](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#webhook-verification-fails)
- [Doc/wiki 全文 sparse 準備](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/guides/installation.ja.md#docwiki-全文-sparse-準備)
