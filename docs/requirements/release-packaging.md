# Release artifact version and publishing

## Purpose

Make the MCP Bundle a release distributes and the bridge it publishes to npm the very files the acceptance check ran on a real device (the files the candidate commit's CI built). Nothing is rebuilt at publish. The version inside both artifacts matches the release tag, and npm publishing uses no long-lived token.

## Requirements

- **R-1 Version source** — The published bridge version is the version committed to the repository in the PR before the release. The release tag (`v` followed by canonical SemVer, without `+` build metadata) must equal it. No version is written at publish.
- **R-2 Where the version is written** — In the PR before the release, `node scripts/sync-release-version.mjs <tag>` sets only these fields to the tag's version: `version` in `package.json`; `version` and `packages[""].version` in `package-lock.json`; `version` in `manifest.json`; `version` and each npm package entry's `version` in `server.json`. Dependency versions, schema identifiers, Node conditions and non-npm registry entries are not changed.
- **R-3 Reject before writing, verify after** — An invalid tag, unreadable or invalid JSON, and a missing version field are rejected before any file is written. After writing, files are read back and each must equal the tag's version. `--check` verifies the match without writing. The CI `package` job runs `--check` with the version in `mcp-server/package.json`, confirming that the four files carry one version before packing.
- **R-4 npm publishing authentication** — npm publishing uses Trusted Publishing (OIDC). The workflow filename registered on npm is `cd.yml`, and the publishing workflow keeps that name. Only the `release` job of `cd.yml` has `id-token: write`. No `NODE_AUTH_TOKEN` / `NPM_TOKEN` is passed to publishing. Every version is published under the `latest` dist-tag. A tag containing `-` (a SemVer pre-release) is refused before anything is created or published; no new prerelease is made, and existing ones are left as they are.
- **R-5 Publish what the acceptance check ran** — The CI `package` job (`.github/workflows/ci.yml`), on pushes to main and pull requests to main, builds the npm tarball (`npm pack`, `github-rag-mcp-<version>.tgz`) and the MCP Bundle (`mcpb pack`, `github-rag-mcp.mcpb`) from `mcp-server/`, and keeps exactly these two as the workflow artifact `github-rag-mcp-packages-<commit SHA>`, for 30 days on push-to-main runs and 7 days on pull request runs. The `CI` gate requires this job to succeed.
  Publishing is done by one hand-started workflow (`.github/workflows/cd.yml`, workflow_dispatch) running `scripts/release-verified.mjs`; it builds nothing. Its inputs are the tag, the acceptance result comment (R-6 format, URL or id) and an optional summary; the candidate commit and the SHA-256 values are read from the comment, never taken as inputs. The workflow checks that the comment sits on an issue of this repository labelled `acceptance`, was written by an OWNER, MEMBER or COLLABORATOR, has verdict `passed`, and names the commit the issue body names as its current candidate. It then checks that the tag does not exist yet (neither a git tag nor a release, drafts included), takes the artifact from the successful CI run of that commit's push to main, and checks that it holds exactly `github-rag-mcp.mcpb` and one `*.tgz`, that the names equal the record's, that each SHA-256 equals the record's, and that the tarball's name and its `package/package.json` are `github-rag-mcp` at the tag's version.
  Only after every match does it create a draft release targeting the recorded commit (body = summary plus generated notes), attach both files, publish the verified tarball file itself to npm, wait up to about 10 minutes for the version to show on the npm registry (continuing as soon as it does), confirm its `dist.integrity` equals that tarball's, and finally publish the release as Latest. The tag is created on the recorded commit at publish. Any failed check fails the run with the reason, deletes the draft it made, and publishes nothing. A version that does not show within the wait also fails the run and deletes the draft; npm may already have taken it, which the retry below covers. There is no path that rebuilds.
  Retry after a partial publish: npm cannot take the same version twice. When npm already holds the version and its `dist.integrity` equals the verified tarball's, the npm publish is skipped and the run continues; when it differs, the run fails and publishes nothing. Publishing the release is the last step, so a run that failed after npm took the tarball proceeds to the release when the workflow is started again with the same record. For a tag whose release is already published, the workflow fails.
- **R-6 Acceptance record format** — The `acceptance` issue body names the current candidate in exactly one line `candidate: <40-digit commit SHA>`. Changing the candidate rewrites that line; results for earlier candidates stay in the thread. The real-device check runs on the files of `github-rag-mcp-packages-<commit SHA>` left by the CI of the candidate commit's push to main. On a pass, one result comment for that candidate carries each of these four lines once, at the start of a line (other text may come before or after). The artifact keys are `mcpb` and `npm`.

  ```
  commit: <40-digit commit SHA>
  mcpb: github-rag-mcp.mcpb <SHA-256>
  npm: github-rag-mcp-<version>.tgz <SHA-256>
  verdict: passed
  ```

  A SHA-256 is 64 hex digits, optionally prefixed with `sha256:`. The R-5 workflow takes this comment's URL or id.

## Scope

- This repository's `.github/workflows/ci.yml` `package` job, `.github/workflows/cd.yml`, the `scripts/release-verified.mjs` it runs, and `scripts/sync-release-version.mjs`, which sets the version.
- Whether and when to create a release is a human judgment and is not covered here (covered: what is checked and published when one is created). Worker deployment is out of scope.
- Actual OIDC publishing is unverified until a publish succeeds on an authorised release. Workflow validation, package dry runs and ordinary CI do not exercise OIDC.

## Pass conditions

- **R-1** — `cd.yml` has no step that writes a version. When the tag and the version inside the tarball differ, the R-5 workflow publishes nothing.
- **R-2** — For tags of several versions, the target fields of the four files agree and other fields are unchanged. Re-running with the same tag writes nothing.
- **R-3** — Invalid tags and each kind of broken input fail without changing any file. The CI `--check` fails without writing for a tag other than the committed version.
- **R-4** — `cd.yml` carries no long-lived npm token and has `id-token: write`. Actual OIDC publishing: in operation (observed on a publish from an authorised release).
- **R-5** — When the current candidate's result comment matches the CI artifact, the run proceeds draft, attach, npm, publish; the release carries the two CI files, npm carries the same tarball, and the tag points at that commit. With no comment, a comment off the `acceptance` issue, one by a non-member, one for another candidate, no run, a missing or expired artifact, missing or extra files, a mismatching name, SHA-256 or version, an existing tag, the same version on npm with other bytes, or a failed npm publish, no release is published and no draft is left. The workflow has no build step and takes no commit or SHA-256 input.
- **R-6** — The passing result comment of the candidate has exactly one each of `commit:`, `mcpb:`, `npm:` and `verdict: passed`.

## Verification

CI runs `node --test scripts/sync-release-version.test.mjs` and `node --test scripts/release-verified.test.mjs` (`.github/workflows/ci.yml`). `release-verified.test.mjs` runs against a fake `gh`, `npm` and npm registry and sends no request to GitHub or npm. The workflow shapes are checked by reading `ci.yml` and `cd.yml`. In test names, `${tag}` expands to four versions (`v0.12.0`, `v1.2.3-rc.1`, `v2.0.0+build.007`, `v3.4.5-beta.0+ci.9`) and `${fault}` to five broken inputs (no npm entry, missing lock root, missing version, invalid JSON, missing file).

- **R-1** — `scripts/release-verified.test.mjs` "release-packaging R-5: cd.yml is started by hand, builds nothing and runs the verified release script" (no `sync-release-version`), "release-packaging R-5: the artifact files are matched by name, SHA-256 and packed version".
- **R-2** — `scripts/sync-release-version.test.mjs` "synchronizes ${tag}, preserves unrelated metadata and replays without writes".
- **R-3** — `scripts/sync-release-version.test.mjs` "rejects invalid release tags before writing metadata", "rejects ${fault} before modifying any metadata", "CI command resolves the default directory and checks the committed version without writing".
- **R-4** — `scripts/release-verified.test.mjs` "release-packaging R-5: cd.yml is started by hand, builds nothing and runs the verified release script", "release-packaging R-4: a SemVer pre-release tag is refused before anything is created or published". Actual OIDC publishing runs only when a release is made, so it is checked in operation: observable through the `cd.yml` run log and the version on the npm registry.
- **R-5** — Each `scripts/release-verified.test.mjs` test whose name starts "release-packaging R-5:" (order on a match, pre-release, npm re-publish handling, the wait for npm to show the version, every failure leaving no release, no npm publish and no draft, draft cleanup, the CI `package` job shape). Publishing on the real GitHub and npm: in operation (it runs only when a release is made; checked on the first release).
- **R-6** — `scripts/release-verified.test.mjs` "release-packaging R-6: the record format is commit, mcpb, npm and verdict lines", "release-packaging R-5 / R-6: the record, the issue and the candidate are checked before anything is made" (fails on a missing or doubled line, a verdict other than `passed`, another candidate). That each release's `acceptance` issue is written in this form: in operation (an issue record, not read by tests; another form stops the R-5 workflow).

## Implementation

- [.github/workflows/ci.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/ci.yml) — `package` job (version check, pack, artifact) and the `CI` gate
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-rag-mcp/blob/main/.github/workflows/cd.yml) — the hand-started publishing workflow
- [scripts/release-verified.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/release-verified.mjs) — record checks, CI artifact download, SHA-256 and version matching, draft / attach / npm / publish
- [scripts/sync-release-version.mjs](https://github.com/Liplus-Project/github-rag-mcp/blob/main/scripts/sync-release-version.mjs) — version validation and synchronisation
- [mcp-server/package.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/package.json), [mcp-server/manifest.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/manifest.json), [mcp-server/server.json](https://github.com/Liplus-Project/github-rag-mcp/blob/main/mcp-server/server.json) — metadata carrying the version
