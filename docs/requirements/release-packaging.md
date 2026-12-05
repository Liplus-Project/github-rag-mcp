# Release artifact version consistency

## Purpose

When a GitHub Release is published, make the version inside both the bridge published to npm and the MCP Bundle attached to the Release match that release tag, and publish to npm without a long-lived token.

## Requirements

- **R-1 Version source** — The published bridge version comes from the GitHub Release tag (`v` followed by canonical SemVer). Versions committed in the repository are placeholders.
- **R-2 Fields synchronised** — Both CD packaging jobs (MCP Bundle and npm publish) run the same command (`node ../scripts/sync-release-version.mjs "$TAG_NAME"`) in `mcp-server/` before pack / publish, setting only these fields to the tag's version: `version` in `package.json`; `version` and `packages[""].version` in `package-lock.json`; `version` in `manifest.json`; `version` and each npm package entry's `version` in `server.json`. Dependency versions, schema identifiers, Node conditions and non-npm registry entries are not changed.
- **R-3 Reject before writing, verify after** — An invalid tag, unreadable or invalid JSON, and a missing version field are rejected before any file is written. After writing, files are read back and each must equal the tag's version. Any failure stops the job before pack / publish. `--check` verifies the match without writing.
- **R-4 npm publishing authentication** — npm publishing uses Trusted Publishing (OIDC), with `contents: read` and `id-token: write` granted only to the npm publish job. No `NODE_AUTH_TOKEN` / `NPM_TOKEN` is passed to publishing. A tag containing `-` (a SemVer pre-release) is published under the `next` dist-tag, any other under `latest`.

## Scope

- When `.github/workflows/cd.yml` runs on a release's `published` event. The synchronisation itself does not create tags, deploy the Worker or publish to npm.
- Actual OIDC publishing is unverified until a publish succeeds on an authorised release. Workflow validation, package dry runs and ordinary CI do not exercise OIDC.

## Pass conditions

- **R-1** — None (observed on a CD run).
- **R-2** — For tags of several versions, the target fields of the four files agree and other fields are unchanged. Re-running with the same tag writes nothing. Both CD jobs run the same relative command before pack / publish.
- **R-3** — Invalid tags and each kind of broken input fail without changing any file.
- **R-4** — None (observed on a publish from an authorised release).

## Verification

CI runs `node --test scripts/sync-release-version.test.mjs` (`.github/workflows/ci.yml`). In test names, `${tag}` expands to four versions (`v0.12.0`, `v1.2.3-rc.1`, `v2.0.0+build.007`, `v3.4.5-beta.0+ci.9`) and `${fault}` to five broken inputs (no npm entry, missing lock root, missing version, invalid JSON, missing file).

- **R-1** — None.
- **R-2** — `scripts/sync-release-version.test.mjs` "synchronizes ${tag}, preserves unrelated metadata and replays without writes", "CD relative command resolves default directory and both jobs run it before output".
- **R-3** — `scripts/sync-release-version.test.mjs` "rejects invalid release tags before writing metadata", "rejects ${fault} before modifying any metadata".
- **R-4** — None. In operation, observable through the release's CD run log and the version on the npm registry.

## Implementation

- [scripts/sync-release-version.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/sync-release-version.mjs) — version validation and synchronisation
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/cd.yml) — packaging and publish jobs
- [mcp-server/package.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/package.json), [mcp-server/manifest.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/manifest.json), [mcp-server/server.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server.json) — synchronised metadata
