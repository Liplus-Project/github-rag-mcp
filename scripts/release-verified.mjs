// Publishes the MCP Bundle and the npm tarball that the candidate commit's main CI
// built, after matching both against the acceptance result comment (#336): the
// commit and both SHA-256 are read from that comment, never taken as inputs.
// Nothing is built here, and nothing is published before every match. A commit
// whose workflow files GitHub would refuse a release for stops the run too (#402).
//
// Order: draft release at the commit, MCP Bundle and npm tarball attached, then
// the verified tarball published to npm (or, on a re-run, confirmed to be the
// version already there byte for byte), then the release published. Any failure
// deletes the draft this run made and exits non-zero with the reason.
//
// Run by .github/workflows/cd.yml:
//   node scripts/release-verified.mjs           match, draft, attach, npm, publish
//   node scripts/release-verified.mjs cleanup   delete the draft a killed run left
// Inputs come from the environment: TAG, ACCEPTANCE_RECORD, SUMMARY,
// GITHUB_REPOSITORY, RUNNER_TEMP. `gh` reads GH_TOKEN itself; `npm publish`
// authenticates through Trusted Publishing (OIDC).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseReleaseTag } from "./sync-release-version.mjs";

export class ReleaseError extends Error {}

const fail = (message) => {
  throw new ReleaseError(message);
};

export const PACKAGE = "github-rag-mcp";
export const MCPB_NAME = `${PACKAGE}.mcpb`;
export const artifactName = (commit) => `${PACKAGE}-packages-${commit}`;
const tarballName = (version) => `${PACKAGE}-${version}.tgz`;

/** Validates the dispatch inputs and returns them normalized. */
export function readInputs({ tag, record, summary }) {
  tag = String(tag ?? "").trim();
  let version;
  try {
    version = parseReleaseTag(tag);
  } catch {
    fail(`the tag is not v-prefixed canonical SemVer: "${tag}"`);
  }
  if (version.includes("-")) fail(`the tag is a SemVer pre-release, which this workflow does not publish: "${tag}"`);
  if (version.includes("+")) fail(`the tag carries build metadata, which npm drops from the version: "${tag}"`);
  record = String(record ?? "").trim();
  const url = record.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+#issuecomment-(\d+)$/);
  const commentId = url ? url[2] : /^\d+$/.test(record) ? record : fail(`the acceptance record is neither a comment URL nor a comment id: "${record}"`);
  return { tag, version, commentId, commentRepo: url?.[1], summary: String(summary ?? "").trim() };
}

const RECORD_AUTHORS = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * The acceptance result in a comment body: one line each of
 *   commit: <40-digit SHA>
 *   mcpb: <file name> <SHA-256>
 *   npm: <file name> <SHA-256>
 *   verdict: passed
 * (docs/requirements/release-packaging.md R-6). A key missing or written twice fails.
 */
export function parseRecord(body) {
  const text = String(body ?? "").replace(/\r\n?/g, "\n");
  const field = (key) => {
    const hits = [...text.matchAll(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, "gm"))];
    if (hits.length !== 1) fail(`the acceptance record must have exactly one "${key}:" line (found ${hits.length})`);
    return hits[0][1];
  };
  const commit = field("commit").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(`the record's commit is not a full 40-digit SHA: "${commit}"`);
  const file = (key) => {
    const match = field(key).match(/^(\S+)\s+(?:sha256:)?([0-9a-fA-F]{64})$/);
    if (!match) fail(`the record's "${key}:" line is not "<file name> <SHA-256>"`);
    return { name: match[1], sha256: match[2].toLowerCase() };
  };
  const mcpb = file("mcpb");
  const npm = file("npm");
  if (field("verdict") !== "passed") fail(`the record's verdict is not "passed"`);
  return { commit, mcpb, npm };
}

/**
 * Reads the acceptance result comment, checks it sits on an `acceptance` issue of
 * this repository, written by a member, for the candidate the issue body names now.
 */
export function readRecord(gh, repo, { commentId, commentRepo }) {
  if (commentRepo && commentRepo.toLowerCase() !== repo.toLowerCase()) fail(`the acceptance record is in ${commentRepo}, not ${repo}`);
  let comment;
  try {
    comment = JSON.parse(gh(["api", `repos/${repo}/issues/comments/${commentId}`]));
  } catch (error) {
    fail(`the acceptance record comment ${commentId} could not be read in ${repo}: ${error.message}`);
  }
  if (!RECORD_AUTHORS.includes(comment.author_association)) fail(`the acceptance record comment ${commentId} was not written by a member of the repository (${comment.author_association})`);
  const issueUrl = String(comment.issue_url ?? "");
  if (!issueUrl.toLowerCase().startsWith(`https://api.github.com/repos/${repo.toLowerCase()}/issues/`)) fail(`the acceptance record comment ${commentId} is not on an issue of ${repo}`);
  const issue = JSON.parse(gh(["api", issueUrl.replace(/^https:\/\/api\.github\.com\//, "")]));
  if (issue.pull_request) fail(`the acceptance record comment ${commentId} is on a pull request, not an issue`);
  if (!(issue.labels ?? []).some((label) => (label.name ?? label) === "acceptance")) fail(`issue #${issue.number}, which holds the acceptance record, is not labelled acceptance`);
  const parsed = parseRecord(comment.body);
  // The issue body names the current candidate; a pass recorded for an earlier one does not publish.
  const candidates = [...String(issue.body ?? "").replace(/\r\n?/g, "\n").matchAll(/^candidate:[ \t]*([0-9a-fA-F]{40})[ \t]*$/gm)];
  if (candidates.length !== 1) fail(`issue #${issue.number} must name the current candidate in exactly one "candidate: <40-digit SHA>" line (found ${candidates.length})`);
  const candidate = candidates[0][1].toLowerCase();
  if (parsed.commit !== candidate) fail(`the acceptance record is for ${parsed.commit}, but issue #${issue.number}'s current candidate is ${candidate}`);
  return { ...parsed, issue: issue.number, url: comment.html_url };
}

/** The bytes of one entry of a gzipped tar (an npm tarball), or undefined. */
export function readTarEntry(gz, wanted) {
  const tar = gunzipSync(gz);
  const text = (start, length) => {
    const raw = tar.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
  };
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = text(offset, 100);
    if (!name) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    const prefix = text(offset + 257, 6).startsWith("ustar") ? text(offset + 345, 155) : "";
    const path = prefix ? `${prefix}/${name}` : name;
    const type = text(offset + 156, 1);
    if (path === wanted && (type === "" || type === "0")) return tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

// How long a version just published to npm may take to show on the registry, and
// how often it is looked for. v0.12.10 took over two minutes (#400).
const REGISTRY_WAIT_MS = 10 * 60 * 1000;
const REGISTRY_INTERVAL_MS = 6000;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/**
 * What the npm registry holds for `version` of the package: its dist.integrity, or
 * null when the version is not there.
 */
export async function registryIntegrity(fetchImpl, version) {
  const response = await fetchImpl(`https://registry.npmjs.org/${PACKAGE}/${encodeURIComponent(version)}`, { headers: { accept: "application/json" } });
  if (response.status === 404) return null;
  if (!response.ok) fail(`the npm registry answered ${response.status} for ${PACKAGE}@${version}`);
  const body = await response.json();
  return body?.dist?.integrity ?? fail(`the npm registry has no integrity for ${PACKAGE}@${version}`);
}

/** The files under `.github/workflows/` at `ref`, as a map of path to blob SHA. */
function workflowFilesAt(gh, repo, ref) {
  const { tree, truncated } = JSON.parse(gh(["api", `repos/${repo}/git/trees/${ref}?recursive=1`]));
  if (truncated) fail(`the file list of ${repo} at ${ref} came back incomplete, so its workflow files cannot be compared`);
  return new Map(tree.filter((entry) => entry.type === "blob" && entry.path.startsWith(".github/workflows/")).map((entry) => [entry.path, entry.sha]));
}

/**
 * GitHub refuses GITHUB_TOKEN a release whose target commit adds or changes a file
 * under `.github/workflows/` compared with the default branch, answering only 404 or
 * "403 Resource not accessible by integration" (#402). Fails naming those files.
 * A file only the default branch has is neither added nor changed, so it passes.
 */
export function checkWorkflows(gh, repo, commit) {
  const branch = JSON.parse(gh(["api", `repos/${repo}`])).default_branch;
  const candidate = workflowFilesAt(gh, repo, commit);
  const current = workflowFilesAt(gh, repo, branch);
  const differing = [...candidate].filter(([path, sha]) => current.get(path) !== sha).map(([path]) => path);
  if (differing.length) {
    fail(
      `the candidate ${commit} holds workflow files that differ from ${branch} or are not on it: ${differing.join(", ")}. GitHub does not let this workflow's token create a release at such a commit. ` +
        `Take a newer commit of ${branch} as the candidate, run the real-device check again on its packages, and start this workflow with the new acceptance record`,
    );
  }
}

/**
 * The release. `gh(args)` runs the GitHub CLI and returns its stdout, throwing on a
 * non-zero exit; `npm(args)` runs the npm CLI the same way; `fetch` reads the npm
 * registry; `sleep(ms)` waits. Tests pass fakes for all four.
 */
export async function release({ gh, npm, fetch: fetchImpl, sleep, repo, workDir, log = console.log, ...raw }) {
  const input = readInputs(raw);
  const { tag, version } = input;
  const record = readRecord(gh, repo, input);
  const { commit } = record;
  log(`acceptance record: ${record.url ?? input.commentId} (issue #${record.issue}), commit ${commit}`);
  const name = artifactName(commit);

  // 1. The tag is new: no git tag and no release (drafts included) carries it.
  const refs = JSON.parse(gh(["api", `repos/${repo}/git/matching-refs/tags/${tag}`]));
  if (refs.some((ref) => ref.ref === `refs/tags/${tag}`)) fail(`the tag ${tag} already exists`);
  const tags = gh(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", ".[].tag_name"]).split(/\r?\n/);
  if (tags.includes(tag)) fail(`a release (or draft) for ${tag} already exists`);

  // 2. The CI run of the push of that commit to main, successful.
  const runs = JSON.parse(gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&branch=main&status=success&per_page=100`])).workflow_runs ?? [];
  const run = runs.filter((r) => r.head_sha === commit && r.event === "push" && r.head_branch === "main" && r.conclusion === "success").sort((a, b) => b.id - a.id)[0];
  if (!run) fail(`no successful CI run of a push to main for ${commit}`);
  log(`CI run: ${run.html_url ?? run.id}`);

  // 3. Its packages artifact, not expired.
  const artifacts = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${run.id}/artifacts?name=${name}`])).artifacts ?? [];
  const artifact = artifacts.find((a) => a.name === name);
  if (!artifact) fail(`CI run ${run.id} has no artifact ${name}`);
  if (artifact.expired) fail(`the artifact ${name} of CI run ${run.id} has expired`);

  // 4. Download it and match each package against the acceptance record.
  const dir = join(workDir, "packages");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  gh(["run", "download", String(run.id), "-R", repo, "-n", name, "-D", dir]);
  const files = filesUnder(dir);
  const mcpb = files.filter((file) => basename(file) === MCPB_NAME);
  const tgz = files.filter((file) => file.endsWith(".tgz"));
  if (mcpb.length !== 1 || tgz.length !== 1 || files.length !== 2) {
    fail(`the artifact must hold one ${MCPB_NAME} and one npm tarball (*.tgz), and nothing else; it holds: ${files.map((file) => basename(file)).join(", ") || "nothing"}`);
  }
  const packages = [
    { key: "mcpb", path: mcpb[0], recorded: record.mcpb },
    { key: "npm", path: tgz[0], recorded: record.npm },
  ];
  for (const item of packages) {
    item.name = basename(item.path);
    item.bytes = readFileSync(item.path);
    item.expected = item.recorded.sha256;
    if (item.name !== item.recorded.name) fail(`the artifact's ${item.key} file is ${item.name}, the acceptance record names ${item.recorded.name}`);
    const actual = sha256(item.bytes);
    if (actual !== item.expected) fail(`${item.name} has SHA-256 ${actual}, the acceptance record says ${item.expected}`);
    log(`${item.name}: SHA-256 matches`);
  }
  const tarball = packages[1];
  if (tarball.name !== tarballName(version)) fail(`the npm tarball is ${tarball.name}, version ${version} packs as ${tarballName(version)}`);
  let manifest;
  try {
    manifest = JSON.parse(readTarEntry(tarball.bytes, "package/package.json")?.toString("utf8"));
  } catch {
    fail(`${tarball.name} holds no readable package/package.json`);
  }
  if (manifest?.name !== PACKAGE || manifest?.version !== version) fail(`${tarball.name} packs ${manifest?.name}@${manifest?.version}, not ${PACKAGE}@${version}`);

  // 5. The commit's workflow files are the default branch's. Read last, right before
  //    the draft, so that a workflow change merged meanwhile is still seen.
  checkWorkflows(gh, repo, commit);

  // 6. Draft, attach, npm, then publish. A failure deletes the draft.
  const marker = join(workDir, "release-draft-id");
  const draftArgs = ["api", "--method", "POST", `repos/${repo}/releases`, "-f", `tag_name=${tag}`, "-f", `target_commitish=${commit}`, "-f", `name=${tag}`, "-F", "draft=true", "-F", "prerelease=false", "-F", "generate_release_notes=true"];
  if (input.summary) draftArgs.push("-f", `body=${input.summary}`);
  const created = JSON.parse(gh(draftArgs));
  writeFileSync(marker, String(created.id));
  try {
    for (const item of packages) {
      const url = `https://uploads.github.com/repos/${repo}/releases/${created.id}/assets?name=${encodeURIComponent(item.name)}`;
      const asset = JSON.parse(gh(["api", "--method", "POST", "-H", "Content-Type: application/octet-stream", url, "--input", item.path]));
      if (asset.digest && asset.digest !== `sha256:${item.expected}`) fail(`the attached ${item.name} has digest ${asset.digest}, expected sha256:${item.expected}`);
      log(`attached ${item.name}`);
    }

    // npm cannot take the same version twice: a version already there is accepted
    // only when it is these exact bytes (a re-run after the npm step succeeded).
    const want = integrity(tarball.bytes);
    const present = await registryIntegrity(fetchImpl, version);
    if (present && present !== want) fail(`${PACKAGE}@${version} is already on npm with integrity ${present}, not the verified tarball's ${want}`);
    if (present) {
      log(`${PACKAGE}@${version} is already on npm with the verified tarball's integrity; not publishing it again`);
    } else {
      npm(["publish", tarball.path, "--access", "public", "--tag", "latest"]);
      let seen = await registryIntegrity(fetchImpl, version);
      for (let waited = 0; !seen && waited < REGISTRY_WAIT_MS; waited += REGISTRY_INTERVAL_MS) {
        await sleep(REGISTRY_INTERVAL_MS);
        seen = await registryIntegrity(fetchImpl, version);
      }
      if (!seen) fail(`${PACKAGE}@${version} did not appear on the npm registry after publishing`);
      if (seen !== want) fail(`${PACKAGE}@${version} on npm has integrity ${seen}, not the verified tarball's ${want}`);
      log(`published ${PACKAGE}@${version} to npm`);
    }

    const published = JSON.parse(gh(["api", "--method", "PATCH", `repos/${repo}/releases/${created.id}`, "-F", "draft=false", "-f", "make_latest=true"]));
    if (published.draft !== false) fail(`the release ${tag} is still a draft after publishing`);
    rmSync(marker, { force: true });
    log(`published ${published.html_url ?? tag} as Latest`);
    return published;
  } catch (error) {
    try {
      cleanup({ gh, repo, workDir, log });
    } catch (cleanupError) {
      log(`the draft could not be deleted here (the workflow's cleanup step retries): ${cleanupError.message}`);
    }
    throw error;
  }
}

/** Deletes the draft this run created, if one is left. A published release is never touched. */
export function cleanup({ gh, repo, workDir, log = console.log }) {
  const marker = join(workDir, "release-draft-id");
  if (!existsSync(marker)) return false;
  const id = readFileSync(marker, "utf8").trim();
  const draft = gh(["api", `repos/${repo}/releases/${id}`, "--jq", ".draft"]).trim();
  if (draft === "true") {
    gh(["api", "--method", "DELETE", `repos/${repo}/releases/${id}`]);
    log(`deleted the draft release ${id}`);
  }
  rmSync(marker, { force: true });
  return draft === "true";
}

const runner = (command) => (args) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env;
  const options = { gh: runner("gh"), repo: env.GITHUB_REPOSITORY, workDir: env.RUNNER_TEMP };
  try {
    if (!options.repo || !options.workDir) fail("GITHUB_REPOSITORY and RUNNER_TEMP are required");
    if (process.argv[2] === "cleanup") cleanup(options);
    else {
      await release({
        ...options,
        npm: runner("npm"),
        fetch: globalThis.fetch,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        tag: env.TAG,
        record: env.ACCEPTANCE_RECORD,
        summary: env.SUMMARY,
      });
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
