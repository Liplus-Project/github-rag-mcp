// The verified release script (release-packaging R-5 / R-6, #336), run against a
// fake `gh`, a fake `npm` and a fake npm registry: no request leaves the process.
// The last tests read the two workflows as text.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { cleanup, parseRecord, readTarEntry, release, ReleaseError } from './release-verified.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const REPO = 'owner/github-rag-mcp';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const VERSION = '0.13.0';
const TGZ_NAME = `github-rag-mcp-${VERSION}.tgz`;
const MCPB_NAME = 'github-rag-mcp.mcpb';
const CI_YML = '.github/workflows/ci.yml';
const CD_YML = '.github/workflows/cd.yml';
const WORKFLOWS = { [CI_YML]: 'c1', [CD_YML]: 'd1' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const integrity = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** A gzipped tar holding `entries` ({ path: text }), as npm pack writes one. */
function tgz(entries) {
  const blocks = [];
  for (const [path, text] of Object.entries(entries)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(path, 0);
    header.write('0000644\0', 100);
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('0', 156);
    header.write('ustar\0', 257);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const packageJson = (over = {}) => JSON.stringify({ name: 'github-rag-mcp', version: VERSION, ...over });
const TGZ = tgz({ 'package/server/index.js': 'console.log(1)\n', 'package/package.json': packageJson() });
const MCPB = Buffer.from('mcp bundle bytes');

/** An acceptance result comment body in the documented format (release-packaging R-6). */
const recordBody = (over = {}) => {
  const fields = { commit: COMMIT, mcpb: `${MCPB_NAME} ${sha256(MCPB)}`, npm: `${TGZ_NAME} sha256:${sha256(TGZ).toUpperCase()}`, verdict: 'passed', ...over };
  return ['実機確認の結果', ...Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`), '', '— Claude Lay'].join('\r\n');
};

/** A fake `gh` over a made-up repository; every call is recorded as its argument list. */
function fakeGh(state = {}) {
  const calls = [];
  const s = {
    comment: { body: recordBody(), author_association: 'MEMBER', issue_url: `https://api.github.com/repos/${REPO}/issues/700`, html_url: `https://github.com/${REPO}/issues/700#issuecomment-99` },
    issue: { number: 700, labels: [{ name: 'acceptance' }, { name: 'ready' }], body: `## 候補\ncandidate: ${COMMIT}\n\n- [ ] item` },
    tags: [],
    releases: [],
    runs: [{ id: 42, head_sha: COMMIT, event: 'push', head_branch: 'main', conclusion: 'success', html_url: 'https://example.test/run/42' }],
    artifacts: [{ name: `github-rag-mcp-packages-${COMMIT}`, expired: false }],
    files: { [MCPB_NAME]: MCPB, [TGZ_NAME]: TGZ },
    candidateWorkflows: WORKFLOWS,
    defaultWorkflows: WORKFLOWS,
    treeTruncated: false,
    failUpload: false,
    ...state,
  };
  const gh = args => {
    calls.push(args);
    const [cmd, ...rest] = args;
    if (cmd === 'run' && rest[0] === 'download') {
      const dir = rest[rest.indexOf('-D') + 1];
      for (const [path, bytes] of Object.entries(s.files)) {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), bytes);
      }
      return '';
    }
    const method = rest.includes('--method') ? rest[rest.indexOf('--method') + 1] : 'GET';
    const url = rest.find(arg => arg.startsWith('repos/') || arg.startsWith('https://'));
    if (method === 'GET' && url === `repos/${REPO}/issues/comments/99`) {
      if (!s.comment) throw new Error('HTTP 404: Not Found');
      return JSON.stringify(s.comment);
    }
    if (method === 'GET' && url === `repos/${REPO}/issues/700`) return JSON.stringify(s.issue);
    if (method === 'GET' && url === `repos/${REPO}`) return JSON.stringify({ default_branch: 'trunk' });
    if (method === 'GET' && url.includes('/git/trees/')) {
      const ref = url.match(/\/git\/trees\/([^?]+)\?recursive=1$/)?.[1];
      assert.ok([COMMIT, 'trunk'].includes(ref), 'the workflow files are read at the recorded commit and the default branch');
      // A file outside .github/workflows/ always differs: it must not count.
      const tree = [
        { path: '.github/workflows', type: 'tree', sha: `tree-${ref}` },
        { path: 'README.md', type: 'blob', sha: `readme-${ref}` },
        ...Object.entries(ref === COMMIT ? s.candidateWorkflows : s.defaultWorkflows).map(([path, sha]) => ({ path, type: 'blob', sha })),
      ];
      return JSON.stringify({ tree, truncated: s.treeTruncated });
    }
    if (method === 'GET' && url.includes('/git/matching-refs/tags/')) return JSON.stringify(s.tags.map(tag => ({ ref: `refs/tags/${tag}` })));
    if (method === 'GET' && url.startsWith(`repos/${REPO}/releases?`)) return s.releases.join('\n');
    if (method === 'GET' && url.includes('/actions/workflows/ci.yml/runs?')) return JSON.stringify({ workflow_runs: s.runs });
    if (method === 'GET' && url.includes('/artifacts?name=')) return JSON.stringify({ artifacts: s.artifacts });
    if (method === 'POST' && url === `repos/${REPO}/releases`) return JSON.stringify({ id: 7, draft: true });
    if (method === 'POST' && url.startsWith('https://uploads.github.com/')) {
      if (s.failUpload) throw new Error('upload failed');
      const path = rest[rest.indexOf('--input') + 1];
      return JSON.stringify({ digest: `sha256:${sha256(readFileSync(path))}` });
    }
    if (method === 'PATCH') return JSON.stringify({ id: 7, draft: false, html_url: 'https://example.test/release' });
    if (method === 'GET' && url === `repos/${REPO}/releases/7`) return `${s.stillDraft ?? true}\n`;
    if (method === 'DELETE') return '';
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  return { gh, calls };
}

/**
 * A fake npm CLI and registry: `registry` is what the registry holds for the version before
 * the run, `hiddenReads` how many reads after the publish still answer 404.
 */
function fakeNpm({ registry = null, published = TGZ, failPublish = false, hiddenReads = 0 } = {}) {
  const calls = [];
  let held = registry;
  let hidden = 0;
  const npm = args => {
    calls.push(args);
    if (failPublish) throw new Error('npm publish failed');
    held = integrity(published);
    hidden = hiddenReads;
    return '';
  };
  const fetch = async url => {
    calls.push(['GET', url]);
    return held === null || hidden-- > 0
      ? { status: 404, ok: false, json: async () => ({}) }
      : { status: 200, ok: true, json: async () => ({ dist: { integrity: held } }) };
  };
  return { npm, fetch, calls };
}

const kinds = calls =>
  calls.map(([cmd, ...rest]) => {
    if (cmd === 'run') return 'download';
    if (cmd === 'publish') return 'npm-publish';
    const method = rest.includes('--method') ? rest[rest.indexOf('--method') + 1] : 'GET';
    if (method === 'POST' && rest.includes(`repos/${REPO}/releases`)) return 'draft';
    if (method === 'POST') return 'upload';
    if (method === 'PATCH') return 'publish';
    if (method === 'DELETE') return 'delete';
    return 'read';
  });

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'github-rag-release-verified-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const inputs = (over = {}) => ({ tag: `v${VERSION}`, record: `https://github.com/${REPO}/issues/700#issuecomment-99`, summary: '概要', ...over });

/** Runs the release with both fakes, in one call order (gh and npm interleaved). */
async function run({ gh: ghState, npm: npmState, ...over } = {}) {
  const order = [];
  const sleeps = [];
  const { gh, calls } = fakeGh(ghState);
  const fake = fakeNpm(npmState);
  return withDir(async workDir => {
    const options = {
      gh: args => (order.push(args), gh(args)),
      npm: args => (order.push(args), fake.npm(args)),
      fetch: fake.fetch,
      sleep: async ms => void sleeps.push(ms),
      repo: REPO, workDir, log: () => {},
      ...inputs(over),
    };
    let error;
    let published;
    try {
      published = await release(options);
    } catch (caught) {
      error = caught;
    }
    return { published, error, calls, order, npmCalls: fake.calls, sleeps, workDir };
  });
}

const refuses = async (over, pattern) => {
  const result = await run(over);
  assert.ok(result.error instanceof Error, `expected a failure, got ${result.published}`);
  assert.match(result.error.message, pattern);
  const k = kinds(result.order);
  assert.ok(!k.includes('publish'), 'the release is not published');
  if (!over?.npm) assert.ok(!k.includes('npm-publish'), 'npm is not published when a check fails');
  if (k.includes('draft')) assert.equal(k.at(-1), 'delete', 'a draft made is deleted');
  return result;
};

/** A refusal reached before any draft, attachment or publish: a ReleaseError naming the reason. */
const refusesEarly = async (over, pattern) => {
  const { error, order } = await refuses(over, pattern);
  assert.ok(error instanceof ReleaseError, `expected a ReleaseError, got ${error}`);
  assert.deepEqual(kinds(order).filter(kind => kind !== 'read' && kind !== 'download'), [], 'nothing is made');
};

test('release-packaging R-5: matching packages go to a draft, then npm, then the release is published as Latest', async () => {
  const { published, error, order } = await run();
  assert.equal(error, undefined);
  assert.equal(published.draft, false);
  assert.deepEqual(kinds(order), ['read', 'read', 'read', 'read', 'read', 'read', 'download', 'read', 'read', 'read', 'draft', 'upload', 'upload', 'npm-publish', 'publish']);
  const draft = order.find(args => kinds([args])[0] === 'draft');
  for (const field of [`tag_name=v${VERSION}`, `target_commitish=${COMMIT}`, 'body=概要', 'draft=true', 'prerelease=false', 'generate_release_notes=true']) assert.ok(draft.includes(field), field);
  const npmPublish = order.find(args => args[0] === 'publish');
  assert.ok(npmPublish[1].endsWith(TGZ_NAME), 'npm publishes the verified tarball file itself');
  assert.deepEqual(npmPublish.slice(2), ['--access', 'public', '--tag', 'latest']);
  assert.ok(order.at(-1).includes('draft=false') && order.at(-1).includes('make_latest=true'));
  assert.ok(order.find(args => args[0] === 'run').includes(`github-rag-mcp-packages-${COMMIT}`), 'the artifact of that commit');
});

test('release-packaging R-4: a SemVer pre-release tag is refused before anything is created or published', async () => {
  await refusesEarly({ tag: 'v0.13.0-rc.1' }, /SemVer pre-release/);
});

test('release-packaging R-5: a re-run after npm already took the verified tarball does not publish it again', async () => {
  const { error, order } = await run({ npm: { registry: integrity(TGZ) } });
  assert.equal(error, undefined);
  assert.ok(!kinds(order).includes('npm-publish'));
  assert.equal(kinds(order).at(-1), 'publish');
});

test('release-packaging R-5: npm holding other bytes for the version publishes nothing and deletes the draft', async () => {
  await refuses({ npm: { registry: integrity(Buffer.from('other')) } }, /already on npm/);
});

test('release-packaging R-5: a failed npm publish leaves no release and no draft', async () => {
  await refuses({ npm: { failPublish: true } }, /npm publish failed/);
});

test('release-packaging R-5: npm serving other bytes after the publish stops the release', async () => {
  await refuses({ npm: { published: Buffer.from('rebuilt') } }, /not the verified tarball/);
});

const total = sleeps => sleeps.reduce((sum, ms) => sum + ms, 0);

test('release-packaging R-5: a version npm shows minutes after the publish is waited for, and no longer', async () => {
  const { error, order, sleeps } = await run({ npm: { hiddenReads: 50 } });
  assert.equal(error, undefined);
  assert.equal(kinds(order).at(-1), 'publish');
  assert.equal(sleeps.length, 50, 'one wait per read that did not find it, none after');
  assert.ok(total(sleeps) > 3 * 60_000, 'longer than the delay seen on v0.12.10');
});

test('release-packaging R-5: a version npm never shows stops the release after ten minutes and deletes the draft', async () => {
  const { sleeps } = await refuses({ npm: { hiddenReads: Infinity } }, /did not appear on the npm registry/);
  assert.equal(total(sleeps), 10 * 60_000);
});

test('release-packaging R-5: a failed attachment deletes the draft and publishes nothing anywhere', async () => {
  const { order } = await refuses({ gh: { failUpload: true } }, /upload failed/);
  assert.ok(!kinds(order).includes('npm-publish'));
});

test('release-packaging R-5 / R-6: the record, the issue and the candidate are checked before anything is made', async () => {
  const comment = over => ({ comment: { body: recordBody(), author_association: 'MEMBER', issue_url: `https://api.github.com/repos/${REPO}/issues/700`, ...over } });
  await refusesEarly({ gh: comment({ author_association: 'NONE' }) }, /not written by a member/);
  await refusesEarly({ gh: comment({ issue_url: 'https://api.github.com/repos/other/repo/issues/700' }) }, /not on an issue of/);
  await refusesEarly({ gh: { comment: null } }, /could not be read/);
  await refusesEarly({ gh: { issue: { number: 700, labels: [{ name: 'ready' }], body: `candidate: ${COMMIT}` } } }, /not labelled acceptance/);
  await refusesEarly({ gh: { issue: { number: 700, labels: [{ name: 'acceptance' }], body: `candidate: ${OTHER}` } } }, /current candidate is/);
  await refusesEarly({ gh: { issue: { number: 700, labels: [{ name: 'acceptance' }], body: `candidate: ${COMMIT}\ncandidate: ${OTHER}` } } }, /exactly one "candidate:/);
  await refusesEarly({ record: 'https://github.com/other/repo/issues/700#issuecomment-99' }, /not owner\/github-rag-mcp/);
  for (const [over, pattern] of [[{ verdict: 'failed' }, /verdict/], [{ npm: undefined }, /exactly one "npm:"/], [{ mcpb: 'github-rag-mcp.mcpb nothex' }, /<file name> <SHA-256>/], [{ commit: 'abc' }, /40-digit/]]) {
    await refusesEarly({ gh: comment({ body: recordBody(over) }) }, pattern);
  }
  const twice = recordBody() + `\r\nmcpb: ${MCPB_NAME} ${sha256(MCPB)}`;
  await refusesEarly({ gh: comment({ body: twice }) }, /exactly one "mcpb:"/);
});

test('release-packaging R-5: inputs, tag, run and artifact are checked before anything is made', async () => {
  await refusesEarly({ tag: 'v1.2' }, /canonical SemVer/);
  await refusesEarly({ tag: 'v0.13.0+build.1' }, /build metadata/);
  await refusesEarly({ record: 'issue 700' }, /neither a comment URL nor a comment id/);
  await refusesEarly({ gh: { tags: [`v${VERSION}`] } }, /already exists/);
  await refusesEarly({ gh: { releases: [`v${VERSION}`] } }, /release \(or draft\)/);
  await refusesEarly({ gh: { runs: [] } }, /no successful CI run/);
  await refusesEarly({ gh: { runs: [{ id: 1, head_sha: COMMIT, event: 'pull_request', head_branch: 'main', conclusion: 'success' }] } }, /no successful CI run/);
  await refusesEarly({ gh: { artifacts: [] } }, /has no artifact/);
  await refusesEarly({ gh: { artifacts: [{ name: `github-rag-mcp-packages-${COMMIT}`, expired: true }] } }, /expired/);
});

test('release-packaging R-5: the artifact files are matched by name, SHA-256 and packed version', async () => {
  await refusesEarly({ gh: { files: { [TGZ_NAME]: TGZ } } }, /must hold one/);
  await refusesEarly({ gh: { files: { [MCPB_NAME]: MCPB, [TGZ_NAME]: TGZ, 'extra.txt': 'x' } } }, /must hold one/);
  await refusesEarly({ gh: { files: { [MCPB_NAME]: Buffer.from('rebuilt'), [TGZ_NAME]: TGZ } } }, /has SHA-256 .* the acceptance record says/);
  await refusesEarly({ gh: { files: { [MCPB_NAME]: MCPB, 'github-rag-mcp-0.12.0.tgz': TGZ } } }, /the acceptance record names/);
  await refusesEarly({ tag: 'v0.14.0' }, /version 0.14.0 packs as/);
  const wrong = tgz({ 'package/package.json': packageJson({ version: '0.12.0' }) });
  const body = recordBody({ npm: `${TGZ_NAME} ${sha256(wrong)}` });
  await refusesEarly({ gh: { files: { [MCPB_NAME]: MCPB, [TGZ_NAME]: wrong }, comment: { body, author_association: 'MEMBER', issue_url: `https://api.github.com/repos/${REPO}/issues/700` } } }, /packs github-rag-mcp@0.12.0/);
});

test('release-packaging R-5: a commit whose workflow files the default branch does not hold is refused before anything is made', async () => {
  await refusesEarly({ gh: { candidateWorkflows: { ...WORKFLOWS, [CD_YML]: 'd0' } } }, /differ from trunk .*cd\.yml/);
  await refusesEarly({ gh: { defaultWorkflows: { [CI_YML]: 'c1' } } }, /not on it: \.github\/workflows\/cd\.yml\./);
  await refusesEarly({ gh: { treeTruncated: true } }, /came back incomplete/);
});

test('release-packaging R-5: the workflow file refusal names only the differing files and says how to go on', async () => {
  const { error } = await refuses({ gh: { candidateWorkflows: { ...WORKFLOWS, [CD_YML]: 'd0', '.github/workflows/old.yml': 'o1' } } }, /cd\.yml, \.github\/workflows\/old\.yml\./);
  assert.ok(!error.message.includes('ci.yml'), 'an unchanged file is not named');
  assert.match(error.message, /newer commit of trunk as the candidate, run the real-device check again/);
});

test('release-packaging R-5: a workflow file only the default branch has does not stop the release', async () => {
  const { published, error } = await run({ gh: { defaultWorkflows: { ...WORKFLOWS, '.github/workflows/new.yml': 'n1' } } });
  assert.equal(error, undefined);
  assert.equal(published.draft, false);
});

test('release-packaging R-5: cleanup deletes a left draft and never a published release', async () => {
  await withDir(async workDir => {
    writeFileSync(join(workDir, 'release-draft-id'), '7');
    const left = fakeGh({ stillDraft: true });
    assert.equal(cleanup({ gh: left.gh, repo: REPO, workDir, log: () => {} }), true);
    assert.equal(kinds(left.calls).at(-1), 'delete');
    writeFileSync(join(workDir, 'release-draft-id'), '7');
    const done = fakeGh({ stillDraft: false });
    assert.equal(cleanup({ gh: done.gh, repo: REPO, workDir, log: () => {} }), false);
    assert.ok(!kinds(done.calls).includes('delete'));
    assert.equal(cleanup({ gh: done.gh, repo: REPO, workDir, log: () => {} }), false, 'no marker, nothing to do');
  });
});

test('release-packaging R-6: the record format is commit, mcpb, npm and verdict lines', () => {
  const parsed = parseRecord(recordBody());
  assert.equal(parsed.commit, COMMIT);
  assert.deepEqual(parsed.mcpb, { name: MCPB_NAME, sha256: sha256(MCPB) });
  assert.deepEqual(parsed.npm, { name: TGZ_NAME, sha256: sha256(TGZ) });
  assert.equal(JSON.parse(readTarEntry(TGZ, 'package/package.json').toString('utf8')).version, VERSION);
  assert.equal(readTarEntry(TGZ, 'package/missing.json'), undefined);
});

const workflow = name => readFileSync(join(scripts, '../.github/workflows', name), 'utf8');

test('release-packaging R-5: cd.yml is started by hand, builds nothing and runs the verified release script', () => {
  const cd = workflow('cd.yml');
  const triggers = cd.slice(cd.indexOf('\non:\n'), cd.indexOf('\nconcurrency:'));
  assert.deepEqual([...triggers.matchAll(/^  (\w+):/gm)].map(match => match[1]), ['workflow_dispatch'], 'started by hand only');
  const inputsBlock = cd.slice(cd.indexOf('    inputs:'), cd.indexOf('\nconcurrency:'));
  assert.deepEqual([...inputsBlock.matchAll(/^      (\w+):$/gm)].map(match => match[1]), ['tag', 'acceptance_record', 'summary'], 'no commit or SHA-256 input');
  for (const build of ['npm ci', 'mcpb pack', 'npm pack', 'sync-release-version', 'upload-artifact', 'npm publish']) assert.ok(!cd.includes(build), `cd.yml runs no ${build}`);
  assert.ok(cd.includes('run: node scripts/release-verified.mjs\n'));
  assert.match(cd, /if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}\n\s+run: node scripts\/release-verified\.mjs cleanup/);
  for (const permission of ['contents: write', 'actions: read', 'id-token: write']) assert.ok(cd.includes(`      ${permission}\n`), permission);
  assert.ok(!/NODE_AUTH_TOKEN|NPM_TOKEN/.test(cd), 'no long-lived npm token');
});

test('release-packaging R-5: CI packs both files from the commit and keeps them as its artifact', () => {
  const ci = workflow('ci.yml');
  const job = ci.slice(ci.indexOf('\n  package:'), ci.indexOf('\n  CI:'));
  const check = 'node scripts/sync-release-version.mjs "v$VERSION" --check';
  assert.ok(job.includes(check), 'the committed version is checked, not written');
  assert.ok(job.indexOf(check) < job.indexOf('npm pack --pack-destination ../dist'));
  assert.ok(job.indexOf('npm pack') < job.indexOf('npx mcpb pack'));
  assert.ok(job.includes('mv mcp-server.mcpb ../dist/github-rag-mcp.mcpb'));
  assert.ok(job.includes('name: github-rag-mcp-packages-${{ github.sha }}'));
  assert.ok(job.includes("retention-days: ${{ github.event_name == 'push' && 30 || 7 }}"));
  assert.match(ci, /needs: \[test, package\]/);
  assert.ok(ci.includes('needs.package.result }}" != "success"'));
});
