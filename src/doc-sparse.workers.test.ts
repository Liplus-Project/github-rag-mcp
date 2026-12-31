import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { upsertFtsRow, prepareFtsRow, queryFts, deleteFtsRow, type FtsUpsertRow } from './fts.js';
import { prepareSparseSource, sparseSourceStatement, gitBlobSha, MAX_RAW_BYTES, type PrefixSnapshot } from './doc-sparse.js';
import { backfillDocSparse, docSparseStats, handleDocSparseAdmin } from './backfill-doc-sparse.js';
import { prepareEmbeddingInput, sha256Hex } from './pipeline/hash.js';
import { processAndUpsertDoc, processAndUpsertWikiDoc } from './pipeline/embed-doc.js';
import type { Env, DocRecord } from './types.js';
import { handlePushEvent } from './webhook.js';
import { pollDocs, pollWiki } from './poller.js';
import { docVectorId, wikiDocVectorId } from './pipeline/vector-id.js';
import { queryMatchedFts, resolveMatchedContexts } from './matched-context.js';

beforeAll(async () => { await applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS); });
afterEach(() => vi.unstubAllGlobals());
const prefix = async (id: string) => (await env.DB_FTS.prepare('SELECT * FROM search_docs WHERE vector_id=?').bind(id).first<PrefixSnapshot>())!;
const owner = (id: string) => env.DB_FTS.prepare('SELECT * FROM doc_sparse_sources WHERE vector_id=?').bind(id).first<{ coverage: string; source_version: string; prefix_revision: number; raw: string; segmented: string; row_bytes: number }>();
const store = () => env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName('global'));
const runtime = (enabled = true) => ({ ...env, DOC_SPARSE_CONTEXT_ENABLED: enabled ? 'true' : undefined,
  AI: { run: vi.fn(async () => ({ data: [[0.1, 0.2]] })) }, VECTORIZE: { upsert: vi.fn(async () => undefined) },
}) as unknown as Env;
async function seed(repo: string, id: string, body: string, legacy = false, path = 'a.md') {
  const record: DocRecord = { repo, path, blobSha: await gitBlobSha(body), updatedAt: '2026-10-13T00:00:00Z' };
  const row: FtsUpsertRow = { repo, vectorId: id, type: 'doc', state: 'active', labels: '', milestone: '', assignees: '',
    updatedAt: record.updatedAt, docPath: record.path, content: prepareEmbeddingInput(record.path, body),
    ...(legacy ? {} : { sourceVersion: record.blobSha }) };
  await upsertFtsRow(env.DB_FTS, row);
  await store().fetch(new Request('http://store/upsert-doc', { method: 'POST', body: JSON.stringify(record) }));
  return { row, record };
}
function mockBlob(body: string, sha: string, before?: () => Promise<void>) {
  vi.stubGlobal('fetch', vi.fn(async () => {
    await before?.();
    return Response.json({ sha, encoding: 'base64', content: btoa(body) });
  }));
}

describe('independent full sparse D1 index', () => {
  it('keeps default-off doc/wiki ingest and retrieval usable before migration 0009', async () => {
    await applyD1Migrations(env.DB_FTS_DOC_LEGACY, env.TEST_MIGRATIONS.filter(m => !m.name.startsWith('0009')));
    const live = { ...runtime(false), DB_FTS: env.DB_FTS_DOC_LEGACY };
    expect((await processAndUpsertDoc(live, store(), 'sparse/legacy-schema', 'a.md', 'legacysentinel', 'old-standin')).embedded).toBe(true);
    expect((await processAndUpsertWikiDoc(live, store(), 'sparse/legacy-schema', 'Home', 'md', 'legacywiki')).embedded).toBe(true);
    expect((await queryFts(live.DB_FTS, 'legacysentinel', 10, { repo: 'sparse/legacy-schema' })).length).toBe(1);
    expect((await queryFts(live.DB_FTS, 'legacywiki', 10, { repo: 'sparse/legacy-schema' })).length).toBe(1);
    expect(await live.DB_FTS.prepare("SELECT name FROM sqlite_master WHERE name='doc_sparse_sources'").first()).toBeNull();
    const columns = (await live.DB_FTS.prepare('PRAGMA table_info(search_docs)').all<{ name: string }>()).results;
    expect(columns.some(c => c.name === 'source_version')).toBe(false);
    expect(live.VECTORIZE.upsert).toHaveBeenCalledTimes(2);
  });

  for (const route of ['push', 'doc-cron', 'wiki-cron']) it(`runs default-off ${route} on the pre-0009 schema`, async () => {
    await applyD1Migrations(env.DB_FTS_DOC_LEGACY, env.TEST_MIGRATIONS.filter(m => !m.name.startsWith('0009')));
    const live = { ...runtime(false), DB_FTS: env.DB_FTS_DOC_LEGACY };
    live.VECTORIZE.deleteByIds = vi.fn(async () => ({ count: 1, mutationId: 'test' }));
    const repo = `sparse/legacy-${route}`;
    const body = 'legacyroute';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/git/trees/')) return Response.json({ tree: [{ path: 'route.md', type: 'blob', sha: 'tree-standin' }], sha: 'tree', truncated: false });
      if (url.includes('/contents/')) return Response.json({ sha: await gitBlobSha(body), content: btoa(body), encoding: 'base64' });
      if (url.includes('.wiki.git/info/refs')) return new Response('refs');
      if (url.endsWith('/wiki/_pages')) return new Response(`<a href="/${repo}/wiki/Home">Home</a>`);
      if (url.endsWith('/Home.md')) return new Response(body);
      throw new Error(`Unexpected new source fetch ${url}`);
    }));
    if (route === 'push') {
      const payload = { repository: { full_name: repo, default_branch: 'main' }, ref: 'refs/heads/main',
        head_commit: { id: 'commit-standin' }, commits: [{ added: ['route.md'], modified: [], removed: [] }] };
      const response = await handlePushEvent(payload, live, store());
      expect((await response.json() as { docs: { embedded: number } }).docs.embedded).toBe(1);
      expect((await handlePushEvent({ ...payload, commits: [{ added: [], modified: [], removed: ['route.md'] }] }, live, store())).status).toBe(202);
      expect(await live.DB_FTS.prepare('SELECT vector_id FROM search_docs WHERE repo=?').bind(repo).first()).toBeNull();
    } else if (route === 'doc-cron') {
      await pollDocs(repo, live, store());
      expect((await queryFts(live.DB_FTS, body, 10, { repo })).length).toBe(1);
    } else {
      expect((await pollWiki(repo, live, store())).embedded).toBe(1);
      expect((await queryFts(live.DB_FTS, body, 10, { repo })).length).toBe(1);
    }
    expect(await live.DB_FTS.prepare("SELECT name FROM sqlite_master WHERE name='doc_sparse_sources'").first()).toBeNull();
  });

  for (const route of ['push', 'doc-poll', 'wiki-poll']) it(`removes the full owner/index through ${route}`, async () => {
    const repo = `sparse/delete-${route}`;
    const live = runtime();
    live.VECTORIZE.deleteByIds = vi.fn(async () => ({ count: 1, mutationId: 'test' }));
    const wiki = route === 'wiki-poll';
    const id = wiki ? await wikiDocVectorId(repo, 'Gone') : await docVectorId(repo, 'gone.md');
    if (wiki) {
      await processAndUpsertWikiDoc(live, store(), repo, 'Gone', 'md', 'teardownneedle');
      await processAndUpsertWikiDoc(live, store(), repo, 'Home', 'md', 'home');
    } else {
      await processAndUpsertDoc(live, store(), repo, 'gone.md', 'teardownneedle', await gitBlobSha('teardownneedle'));
    }
    expect(await owner(id)).not.toBeNull();
    if (route === 'push') {
      const response = await handlePushEvent({ repository: { full_name: repo, default_branch: 'main' }, ref: 'refs/heads/main',
        commits: [{ added: [], modified: [], removed: ['gone.md'] }] }, live, store());
      expect(response.status).toBe(202);
    } else if (route === 'doc-poll') {
      const keep = await seed(repo, 'sparse-kept', 'keep', false, 'keep.md');
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sha: 'tree', tree: [{ path: 'keep.md', type: 'blob', sha: keep.record.blobSha }], truncated: false })));
      await pollDocs(repo, live, store());
    } else {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('.wiki.git/info/refs')) return new Response('refs');
        if (url.endsWith('/wiki/_pages')) return new Response(`<a href="/${repo}/wiki/Home">Home</a>`);
        if (url.endsWith('/Home.md')) return new Response('home');
        return new Response('missing', { status: 404 });
      }));
      const summary = await pollWiki(repo, live, store());
      expect(summary.removed).toBe(1);
    }
    expect(await owner(id)).toBeNull();
    expect(await env.DB_FTS.prepare('SELECT vector_id FROM search_docs WHERE vector_id=?').bind(id).first()).toBeNull();
    expect((await env.DB_FTS.prepare("SELECT COUNT(*) AS n FROM doc_sparse_fts_v1 WHERE doc_sparse_fts_v1 MATCH 'teardownneedle'").first<{ n: number }>())!.n).toBe(0);
    await env.DB_FTS.prepare("INSERT INTO doc_sparse_fts_v1(doc_sparse_fts_v1,rank) VALUES('integrity-check',1)").run();
  });

  it('indexes the tail independently, remains one row, leaves prefix candidates unchanged', async () => {
    const body = 'prefix '.repeat(1500) + 'tailneedle';
    const { record } = await seed('sparse/tail', 'sparse-tail', body);
    const snapshot = await prefix('sparse-tail');
    const source = await prepareSparseSource('sparse-tail', 'doc', 'a.md', body, record.blobSha, snapshot.indexed_at);
    await sparseSourceStatement(env.DB_FTS, source, snapshot).all();
    await sparseSourceStatement(env.DB_FTS, source, snapshot).all();
    expect((await queryFts(env.DB_FTS, 'tailneedle', 10, { repo: 'sparse/tail' })).length).toBe(0);
    expect((await env.DB_FTS.prepare("SELECT COUNT(*) AS n FROM doc_sparse_fts_v1 WHERE doc_sparse_fts_v1 MATCH 'tailneedle'").first<{ n: number }>())!.n).toBe(1);
    expect((await owner('sparse-tail'))?.raw).toContain('tailneedle');
    expect((await docSparseStats(env.DB_FTS, { repo: 'sparse/tail', type: 'doc' })).rows[0]).toMatchObject({ coverage: 'full', count: 1 });
  });

  it('rejects stale snapshots after prefix update/delete and invalidates the old full row', async () => {
    const { row, record } = await seed('sparse/cas', 'sparse-cas', 'oldterm');
    const old = await prefix('sparse-cas');
    const source = await prepareSparseSource(row.vectorId, 'doc', 'a.md', 'oldterm', record.blobSha, old.indexed_at);
    await sparseSourceStatement(env.DB_FTS, source, old).all();
    await upsertFtsRow(env.DB_FTS, { ...row, content: 'a.md\n\nnewterm', sourceVersion: await gitBlobSha('newterm') });
    expect(await owner(row.vectorId)).toBeNull();
    expect((await sparseSourceStatement(env.DB_FTS, source, old).all()).results).toEqual([]);
    await deleteFtsRow(env.DB_FTS, row.vectorId);
    expect((await sparseSourceStatement(env.DB_FTS, source, old).all()).results).toEqual([]);
  });

  it('rolls prefix changes back when the same D1 batch fails', async () => {
    const { row } = await seed('sparse/atomic', 'sparse-atomic', 'before');
    await expect(env.DB_FTS.batch([prepareFtsRow(env.DB_FTS, { ...row, content: 'after' }),
      env.DB_FTS.prepare('INSERT INTO table_that_does_not_exist VALUES(1)')])).rejects.toThrow();
    expect((await prefix(row.vectorId)).content).toBe('a.md\n\nbefore');
  });

  it('keeps out-of-range owners out of FTS and removes owners on repo-wide delete', async () => {
    const body = 'x'.repeat(MAX_RAW_BYTES);
    const { row, record } = await seed('sparse/large', 'sparse-large', body);
    const snap = await prefix(row.vectorId);
    await sparseSourceStatement(env.DB_FTS, await prepareSparseSource(row.vectorId, 'doc', 'a.md', body, record.blobSha, snap.indexed_at), snap).all();
    expect((await owner(row.vectorId))?.coverage).toBe('out_of_range');
    await env.DB_FTS.prepare('DELETE FROM search_docs WHERE repo=?').bind('sparse/large').run();
    expect(await owner(row.vectorId)).toBeNull();
    await env.DB_FTS.prepare("INSERT INTO doc_sparse_fts_v1(doc_sparse_fts_v1,rank) VALUES('integrity-check',1)").run();
  });

  it('writes full doc/wiki and advances store only after D1 success; default off adds no owner', async () => {
    const live = runtime();
    const docBody = 'document';
    expect((await processAndUpsertDoc(live, store(), 'sparse/ingest', 'a.md', docBody, await gitBlobSha(docBody))).embedded).toBe(true);
    expect((await processAndUpsertWikiDoc(live, store(), 'sparse/ingest', 'Home', 'md', 'wiki text')).embedded).toBe(true);
    const ids = (await env.DB_FTS.prepare('SELECT vector_id FROM search_docs WHERE repo=?').bind('sparse/ingest').all<{ vector_id: string }>()).results;
    for (const id of ids) expect((await owner(id.vector_id))?.coverage).toBe('full');
    const bad = { ...live, DB_FTS: { prepare: env.DB_FTS.prepare.bind(env.DB_FTS), batch: async () => { throw new Error('full write failed'); } } } as unknown as Env;
    const writes: Request[] = [];
    const fakeStore = { fetch: async (r: Request) => { writes.push(r); return new Response('ok'); } } as unknown as DurableObjectStub;
    expect((await processAndUpsertDoc(bad, fakeStore, 'sparse/failed', 'a.md', docBody, await gitBlobSha(docBody))).failed).toBe(true);
    expect((await processAndUpsertWikiDoc(bad, fakeStore, 'sparse/failed', 'Home', 'md', docBody)).failed).toBe(true);
    expect(writes).toHaveLength(0);
    const disabled = runtime(false);
    await processAndUpsertDoc(disabled, store(), 'sparse/off', 'a.md', docBody, 'standin');
    expect((await env.DB_FTS.prepare('SELECT COUNT(*) AS n FROM doc_sparse_sources s JOIN search_docs d USING(vector_id) WHERE d.repo=?').bind('sparse/off').first<{ n: number }>())!.n).toBe(0);
    expect(disabled.VECTORIZE.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('bounded operator backfill', () => {
  for (const type of ['doc', 'wiki_doc'] as const) it(`reconciles prepared A then default-off B before enable for ${type}`, async () => {
    const repo = `sparse/reconcile-${type}`;
    const a = 'prefix '.repeat(1400) + 'tail-a';
    const b = 'prefix '.repeat(1400) + 'tail-b';
    const live = runtime(); const disabled = { ...live, DOC_SPARSE_CONTEXT_ENABLED: undefined };
    const path = type === 'doc' ? 'a.md' : 'Home';
    const id = type === 'doc' ? await docVectorId(repo, path) : await wikiDocVectorId(repo, path);
    const version = type === 'doc' ? await gitBlobSha(b) : await sha256Hex(b);
    if (type === 'doc') {
      await processAndUpsertDoc(live, store(), repo, path, a, await gitBlobSha(a));
      await processAndUpsertDoc(disabled, store(), repo, path, b, version);
      mockBlob(b, version);
    } else {
      await processAndUpsertWikiDoc(live, store(), repo, path, 'md', a);
      await processAndUpsertWikiDoc(disabled, store(), repo, path, 'md', b);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(b)));
    }
    expect((await prefix(id)).source_version).not.toBe(version);
    expect(await owner(id)).toBeNull();
    vi.mocked(live.AI.run).mockClear(); vi.mocked(live.VECTORIZE.upsert).mockClear();
    const opts = { repo, type };
    const before = await prefix(id);
    expect((await backfillDocSparse(disabled, opts)).results[0]).toMatchObject({ status: 'success', prefix_version_repair: true });
    expect((await prefix(id)).source_version).not.toBe(version);
    expect((await backfillDocSparse(disabled, { ...opts, apply: true })).results[0]).toMatchObject({ status: 'success', prefix_version_repair: true });
    expect((await prefix(id)).source_version).toBe(version);
    expect((await prefix(id)).source_revision).toBe(before.source_revision! + 1);
    expect((await owner(id))?.source_version).toBe(version);
    expect((await owner(id))?.prefix_revision).toBe(before.source_revision! + 1);
    expect((await backfillDocSparse(disabled, { ...opts, apply: true })).results[0].status).toBe('unchanged');
    expect((await docSparseStats(env.DB_FTS, opts)).rows[0]).toMatchObject({ coverage: 'full', count: 1, legacy_version_unverified: 0 });
    expect(live.AI.run).not.toHaveBeenCalled(); expect(live.VECTORIZE.upsert).not.toHaveBeenCalled();
  });

  for (const type of ['doc', 'wiki_doc'] as const) for (const race of ['same-fields-C', 'same-fields-C-plan', 'delete', 'batch-failure']) {
    it(`refuses/rolls back ${race} during version repair for ${type}`, async () => {
      const repo = `sparse/repair-${type}-${race}`;
      const path = type === 'doc' ? 'a.md' : 'Home';
      const id = type === 'doc' ? await docVectorId(repo, path) : await wikiDocVectorId(repo, path);
      const a = 'prefix '.repeat(1400) + 'tail-A'; const b = 'prefix '.repeat(1400) + 'tail-B';
      const version = type === 'doc' ? await gitBlobSha(b) : await sha256Hex(b);
      const live = runtime(); const disabled = { ...live, DOC_SPARSE_CONTEXT_ENABLED: undefined };
      if (type === 'doc') {
        await processAndUpsertDoc(live, store(), repo, path, a, await gitBlobSha(a));
        await processAndUpsertDoc(disabled, store(), repo, path, b, version);
      } else {
        await processAndUpsertWikiDoc(live, store(), repo, path, 'md', a);
        await processAndUpsertWikiDoc(disabled, store(), repo, path, 'md', b);
      }
      const before = await prefix(id);
      const duringFetch = async () => {
        if (race === 'delete') await deleteFtsRow(env.DB_FTS, id);
        if (race.startsWith('same-fields-C')) {
          // Observe C's prefix write before its DO commit, even when its changed
          // tail leaves all old text/timestamp/version fields identical.
          await env.DB_FTS.prepare('UPDATE search_docs SET content=content, updated_at=updated_at, indexed_at=indexed_at WHERE vector_id=?').bind(id).run();
        }
      };
      if (type === 'doc') mockBlob(b, version, duringFetch);
      else vi.stubGlobal('fetch', vi.fn(async () => { await duringFetch(); return new Response(b); }));
      let batchResults: D1Result[] = [];
      const db = { prepare: env.DB_FTS.prepare.bind(env.DB_FTS), batch: async (statements: D1PreparedStatement[]) => {
        if (race === 'batch-failure') return env.DB_FTS.batch([...statements, env.DB_FTS.prepare('INSERT INTO missing_repair_table VALUES(1)')]);
        batchResults = await env.DB_FTS.batch(statements); return batchResults;
      } } as unknown as D1Database;
      const result = await backfillDocSparse({ ...disabled, DB_FTS: db }, { repo, type, apply: !race.endsWith('-plan') });
      expect(result.results[0].status).toBe(race === 'batch-failure' ? 'retryable_error' : 'conflict');
      expect(await owner(id)).toBeNull();
      if (race === 'delete') expect(await env.DB_FTS.prepare('SELECT vector_id FROM search_docs WHERE vector_id=?').bind(id).first()).toBeNull();
      else {
        const after = await prefix(id);
        expect(after.source_version).toBe(before.source_version);
        expect(after.content).toBe(before.content); expect(after.indexed_at).toBe(before.indexed_at); expect(after.updated_at).toBe(before.updated_at);
        expect(after.source_revision).toBe(before.source_revision! + (race.startsWith('same-fields-C') ? 1 : 0));
      }
      if (race !== 'batch-failure' && !race.endsWith('-plan')) {
        expect(batchResults[0].results).toEqual([]); expect(batchResults[1].results).toEqual([]);
      }
      await env.DB_FTS.prepare("INSERT INTO doc_sparse_fts_v1(doc_sparse_fts_v1,rank) VALUES('integrity-check',1)").run();
      if (race === 'batch-failure') {
        expect(result.next_cursor).toBe(0);
        expect((await backfillDocSparse(disabled, { repo, type, apply: true })).results[0].status).toBe('success');
      }
    });
  }


  it('resumes a source deferred by the remaining byte budget rather than skipping it', async () => {
    const first = await seed('sparse/byte-resume', 'sparse-byte-first', 'abcdef', false, 'first.md');
    const second = await seed('sparse/byte-resume', 'sparse-byte-second', 'uvwxyz', false, 'second.md');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const one = url.endsWith(first.record.blobSha);
      return Response.json({ sha: one ? first.record.blobSha : second.record.blobSha,
        encoding: 'base64', content: btoa(one ? 'abcdef' : 'uvwxyz') });
    }));
    const opts = { repo: first.record.repo, type: 'doc' as const, apply: true, maxBytes: 10 };
    const limited = await backfillDocSparse(runtime(false), opts);
    expect(limited.results.map(r => r.status)).toEqual(['success', 'retryable_error']);
    expect(limited.results[1].reason).toBe('byte_budget_deferred');
    expect(await owner(second.row.vectorId)).toBeNull();
    const resumed = await backfillDocSparse(runtime(false), { ...opts, cursor: limited.next_cursor! });
    expect(resumed.results[0].status).toBe('success'); expect(resumed.next_cursor).toBeNull();
    expect(await owner(second.row.vectorId)).not.toBeNull();
  });

  it('requires operator authentication and rejects invalid/broad scopes', async () => {
    const live = { ...runtime(), GITHUB_TOKEN: 'test-github-fetch', ADMIN_TOKEN: 'test-admin' } as Env;
    const endpoints = ['backfill-doc-sparse', 'doc-sparse-stats'].map(path => `http://test/admin/${path}?repo=sparse/auth&type=doc`);
    const endpoint = endpoints[0];
    for (const endpoint of endpoints) {
      expect((await handleDocSparseAdmin(new Request(endpoint, { method: 'POST' }), live)).status).toBe(401);
      const invalidHeaders: Record<string, string>[] = [
        { ADMIN_TOKEN: 'wrong' },
        { ADMIN_TOKEN: 'test-github-fetch' },
        { GITHUB_TOKEN: 'test-github-fetch' },
        { GITHUB_TOKEN: 'test-admin' },
        { Authorization: 'Bearer test-github-fetch' },
        { Authorization: 'Bearer wrong' },
        { Authorization: 'Bearer test-admin' },
        { Authorization: 'test-admin' },
        { Authorization: 'bearer test-admin' },
      ];
      for (const headers of invalidHeaders) {
        expect((await handleDocSparseAdmin(new Request(endpoint, { method: 'POST', headers }), live)).status).toBe(401);
      }
      for (const token of [undefined, '', ' ']) {
        expect((await handleDocSparseAdmin(new Request(endpoint, { method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' } }),
          { ...live, ADMIN_TOKEN: token } as unknown as Env)).status).toBe(401);
      }
    }
    for (const suffix of ['&limit=11', '&max_bytes=1048577', '&cursor=-1', '&apply=yes']) {
      expect((await handleDocSparseAdmin(new Request(endpoint + suffix, { method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' } }), live)).status).toBe(400);
    }
    const planned = await handleDocSparseAdmin(new Request(endpoint, { method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' } }), live);
    expect(planned.status).toBe(200); expect(await planned.json()).toMatchObject({ mode: 'plan', scanned: 0 });
    const stats = await handleDocSparseAdmin(new Request('http://test/admin/doc-sparse-stats?repo=sparse/auth&type=doc', {
      method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' },
    }), live);
    expect(stats.status).toBe(200);
    expect((await handleDocSparseAdmin(new Request('http://test/admin/doc-sparse-stats?repo=sparse/auth&type=doc', {
      method: 'POST', headers: { Authorization: 'Bearer test-admin' },
    }), live)).status).toBe(401);
    const seeded = await seed('sparse/auth-fetch', 'sparse-auth-fetch', 'auth source');
    mockBlob('auth source', seeded.record.blobSha);
    const applied = await handleDocSparseAdmin(new Request('http://test/admin/backfill-doc-sparse?repo=sparse/auth-fetch&type=doc&apply=true', {
      method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' },
    }), live);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ counts: { success: 1 } });
    const fetchOptions = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect((fetchOptions.headers as Record<string, string>).Authorization).toBe('Bearer test-github-fetch');
  });

  it('reports the preparation counts of the requested repository and type only', async () => {
    const repo = 'sparse/stats';
    const live = { ...runtime(), ADMIN_TOKEN: 'test-admin' } as Env;
    const prepare = async (id: string, body: string, path: string, inRepo = repo) => {
      const { row, record } = await seed(inRepo, id, body, false, path);
      const snap = await prefix(id);
      const source = await prepareSparseSource(id, 'doc', path, body, record.blobSha, snap.indexed_at);
      await sparseSourceStatement(env.DB_FTS, source, snap).all();
      return { row, source };
    };
    const full = [await prepare('stats-full-1', 'one', '1.md'), await prepare('stats-full-2', 'two two', '2.md')];
    await prepare('stats-large', 'x'.repeat(MAX_RAW_BYTES), 'large.md');
    await seed(repo, 'stats-unprepared-1', 'three', false, '3.md');
    await seed(repo, 'stats-unprepared-2', 'four', false, '4.md');
    await seed(repo, 'stats-unprepared-3', 'five', false, '5.md');
    await prepare('stats-stale', 'six', '6.md');
    // The prefix moved on without the trigger that drops the full source.
    await env.DB_FTS.prepare("UPDATE doc_sparse_sources SET source_version='older' WHERE vector_id='stats-stale'").run();
    await prepare('stats-elsewhere', 'seven', '7.md', 'sparse/stats-other');
    await upsertFtsRow(env.DB_FTS, { repo, vectorId: 'stats-wiki', type: 'wiki_doc', state: 'active', labels: '', milestone: '',
      assignees: '', updatedAt: '2026-10-13T00:00:00Z', docPath: 'Home', content: 'wiki' });

    const stats = async (type: string) => {
      const response = await handleDocSparseAdmin(new Request(`http://test/admin/doc-sparse-stats?repo=${repo}&type=${type}`, {
        method: 'POST', headers: { ADMIN_TOKEN: 'test-admin' },
      }), live);
      expect(response.status).toBe(200);
      return await response.json() as { source_count: number; rows: Array<Record<string, unknown>> };
    };
    const docs = await stats('doc');
    expect(docs).toMatchObject({ repo, type: 'doc', population: 'indexed_prefix_owners', source_count: 7 });
    expect(Object.fromEntries(docs.rows.map(r => [r.coverage, r.count]))).toEqual({
      full: 2, out_of_range: 1, unprepared: 3, version_mismatch: 1,
    });
    expect(docs.rows.find(r => r.coverage === 'full')).toMatchObject({
      raw_bytes: full.reduce((n, f) => n + f.source.rawBytes!, 0),
      segmented_bytes: full.reduce((n, f) => n + f.source.segmentedBytes!, 0),
      row_bytes: full.reduce((n, f) => n + f.source.rowBytes, 0),
    });
    const wiki = await stats('wiki_doc');
    expect(wiki.source_count).toBe(1);
    expect(wiki.rows).toMatchObject([{ coverage: 'unprepared', count: 1 }]);
  });

  // Runs in workerd: the PKCS#1 wrapping is checked against the runtime's own WebCrypto.
  it('reads blobs with the App installation token while admin auth uses ADMIN_TOKEN', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey) as ArrayBuffer);
    const pem = `-----BEGIN RSA PRIVATE KEY-----
${btoa(String.fromCharCode(...pkcs8.slice(26)))}
-----END RSA PRIVATE KEY-----`;
    const live = { ...runtime(), GITHUB_TOKEN: 'test-github-fetch', ADMIN_TOKEN: 'test-admin', GITHUB_APP_ID: '4242', GITHUB_APP_INSTALLATION_ID: '99',
      GITHUB_APP_PRIVATE_KEY: pem } as Env;
    const { record } = await seed('sparse/app-auth', 'sparse-app-auth', 'app source');
    const post = (token: string) => handleDocSparseAdmin(new Request(
      'http://test/admin/backfill-doc-sparse?repo=sparse/app-auth&type=doc', { method: 'POST', headers: { ADMIN_TOKEN: token } }), live);
    const authorizations: string[] = [];
    let issue = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      authorizations.push((init.headers as Record<string, string>).Authorization);
      if (!url.endsWith('/app/installations/99/access_tokens')) {
        return Response.json({ sha: record.blobSha, encoding: 'base64', content: btoa('app source') });
      }
      return issue ? Response.json({ token: 'test-installation', expires_at: new Date(Date.now() + 3600_000).toISOString() })
        : new Response('refused', { status: 401 });
    }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await (await post('test-admin')).json()).toMatchObject({ counts: { retryable_error: 1 }, next_cursor: 0 });
    expect(authorizations).toHaveLength(1);
    expect(JSON.stringify(error.mock.calls)).toContain('installation token unavailable');
    error.mockRestore();

    issue = true;
    expect((await post('test-installation')).status).toBe(401);
    expect(await (await post('test-admin')).json()).toMatchObject({ counts: { success: 1 } });
    expect(authorizations).toHaveLength(3);
    expect(authorizations[2]).toBe('Bearer test-installation');
    const [header, payload, signature] = authorizations[1].replace('Bearer ', '').split('.');
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey,
      Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)),
      new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
  });

  it('plans without writes, applies a legacy prefix without embedding, and skips a rerun', async () => {
    const { record } = await seed('sparse/backfill', 'sparse-backfill', 'backfill body', true);
    const live = runtime(false); mockBlob('backfill body', record.blobSha);
    const opts = { repo: record.repo, type: 'doc' as const };
    expect((await backfillDocSparse(live, opts)).results[0].status).toBe('success');
    expect(await owner('sparse-backfill')).toBeNull();
    expect((await backfillDocSparse(live, { ...opts, apply: true })).results[0].status).toBe('success');
    expect((await backfillDocSparse(live, { ...opts, apply: true })).results[0].status).toBe('unchanged');
    expect(live.AI.run).not.toHaveBeenCalled(); expect(live.VECTORIZE.upsert).not.toHaveBeenCalled();
  });

  it('reports a concurrent update as conflict without overwriting it', async () => {
    const { row, record } = await seed('sparse/backfill-race', 'sparse-backfill-race', 'old');
    mockBlob('old', record.blobSha, async () => {
      await upsertFtsRow(env.DB_FTS, { ...row, content: 'a.md\n\nnew', sourceVersion: await gitBlobSha('new') });
    });
    const result = await backfillDocSparse(runtime(false), { repo: record.repo, type: 'doc', apply: true });
    expect(result.results[0]).toMatchObject({ status: 'conflict', reason: 'prefix_changed' });
    expect(await owner(row.vectorId)).toBeNull();
  });

  it('retains the cursor at retryable errors and resumes from the same source', async () => {
    const { record } = await seed('sparse/retry', 'sparse-retry', 'retry');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network'); }));
    const opts = { repo: record.repo, type: 'doc' as const, apply: true, limit: 1 };
    const failed = await backfillDocSparse(runtime(false), opts);
    expect(failed.next_cursor).toBe(0); expect(failed.results[0].status).toBe('retryable_error');
    mockBlob('retry', record.blobSha);
    const repaired = await backfillDocSparse(runtime(false), { ...opts, cursor: failed.next_cursor! });
    expect(repaired.results[0].status).toBe('success');
    expect((await backfillDocSparse(runtime(false), { ...opts, cursor: repaired.next_cursor! })).next_cursor).toBeNull();
  });

  it('does not invent wiki history or hashes when the bounded reader cannot acquire it', async () => {
    const live = runtime();
    await processAndUpsertWikiDoc(runtime(false), store(), 'sparse/wiki-conflict', 'Home', 'md', 'past');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('current')));
    const result = await backfillDocSparse(live, { repo: 'sparse/wiki-conflict', type: 'wiki_doc', apply: true });
    expect(result.results[0].status).toBe('conflict');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x'.repeat(100))));
    const large = await backfillDocSparse(live, { repo: 'sparse/wiki-conflict', type: 'wiki_doc', maxBytes: 10, apply: true });
    expect(large.results[0]).toMatchObject({ status: 'conflict', reason: 'source_byte_limit_unverified' });
    expect(large.results[0].raw_bytes).toBeUndefined();
    expect(large.source_bytes).toBe(0); expect(large.budget_exhausted).toBe(true);
    expect((await docSparseStats(env.DB_FTS, { repo: 'sparse/wiki-conflict', type: 'wiki_doc' })).rows[0]).toMatchObject({ coverage: 'unprepared' });
  });
});

describe('sources with a BOM or bytes that are not UTF-8', () => {
  // Each character is one source byte. The tail lies beyond the prefix ceiling.
  const INVALID = '\xef\xbb\xbfhead\xff\xc3(\r\n' + 'prefix '.repeat(1400) + 'tailneedle\xfe';
  const bytesOf = (binary: string) => Uint8Array.from(binary, c => c.charCodeAt(0));
  // Prefix text as ingest decodes it: docs drop a BOM, wiki pages go through the runtime's own `text()`.
  const replaced = async (binary: string, wiki = false) => wiki ? await new Response(bytesOf(binary)).text() : new TextDecoder().decode(bytesOf(binary));
  const blobShaOf = async (binary: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1',
    bytesOf(`blob ${binary.length}\0${binary}`))), v => v.toString(16).padStart(2, '0')).join('');
  const calls = (part: string) => vi.mocked(fetch).mock.calls.map(c => String(c[0])).filter(url => url.includes(part));
  const row = (id: string) => env.DB_FTS.prepare('SELECT * FROM doc_sparse_sources WHERE vector_id=?').bind(id).first<Record<string, unknown>>();

  /** GitHub holding one repository's docs and wiki pages, given as source bytes. */
  function mockGitHub(repo: string, docs: Record<string, string>, pages: Record<string, string> = {}) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const blob = async (binary: string) => Response.json({ sha: await blobShaOf(binary), encoding: 'base64', content: btoa(binary) });
      if (url.includes('/git/trees/')) return Response.json({ sha: 'tree', truncated: false,
        tree: await Promise.all(Object.entries(docs).map(async ([path, b]) => ({ path, type: 'blob', sha: await blobShaOf(b) }))) });
      for (const [path, binary] of Object.entries(docs)) {
        if (url.endsWith(`/contents/${path}`) || url.endsWith(`/git/blobs/${await blobShaOf(binary)}`)) return blob(binary);
      }
      if (url.includes('.wiki.git/info/refs')) return new Response('refs');
      if (url.endsWith('/wiki/_pages')) return new Response(Object.keys(pages).map(p => `<a href="/${repo}/wiki/${p}">${p}</a>`).join(''));
      for (const [page, binary] of Object.entries(pages)) if (url.endsWith(`/${page}.md`)) return new Response(bytesOf(binary));
      return new Response('missing', { status: 404 });
    }));
  }
  const push = (repo: string, live: Env) => handlePushEvent({ repository: { full_name: repo, default_branch: 'main' },
    ref: 'refs/heads/main', commits: [{ added: ['bad.md'], modified: [], removed: [] }] }, live, store());
  async function expectPrefixOnly(id: string, path: string, body: string, version: string) {
    expect(await prefix(id)).toMatchObject({ content: prepareEmbeddingInput(path, body), source_version: version });
    expect(await row(id)).toMatchObject({ coverage: 'out_of_range', reason: 'invalid_utf8', source_version: version,
      raw: null, segmented: null, raw_bytes: null, segmented_bytes: null, source_hash: null, body_hash: null, raw_hash: null });
  }

  for (const first of ['cron', 'push']) it(`indexes the prefix of a doc through ${first} and does not fetch it again on the next cron`, async () => {
    const repo = `invalid/doc-${first}`; const live = runtime();
    const id = await docVectorId(repo, 'bad.md');
    mockGitHub(repo, { 'bad.md': INVALID });
    if (first === 'push') expect((await (await push(repo, live)).json() as { docs: object }).docs).toMatchObject({ embedded: 1, failed: 0 });
    else await pollDocs(repo, live, store());
    await expectPrefixOnly(id, 'bad.md', await replaced(INVALID), await blobShaOf(INVALID));
    vi.mocked(fetch).mockClear();
    await pollDocs(repo, live, store());
    expect(calls('/git/trees/')).toHaveLength(1);
    expect(calls('/git/blobs/')).toEqual([]);
    expect(live.AI.run).toHaveBeenCalledTimes(1);
  });

  it('indexes the prefix of a wiki page through cron, with the version the next cron and preparation compare', async () => {
    const repo = 'invalid/wiki-cron'; const live = runtime();
    const id = await wikiDocVectorId(repo, 'Home');
    mockGitHub(repo, {}, { Home: INVALID });
    expect(await pollWiki(repo, live, store())).toMatchObject({ embedded: 1, failed: 0 });
    const body = await replaced(INVALID, true);
    await expectPrefixOnly(id, 'Home', body, await sha256Hex(body));
    expect(await pollWiki(repo, live, store())).toMatchObject({ embedded: 0, failed: 0 });
    const opts = { repo, type: 'wiki_doc' as const, apply: true };
    expect((await backfillDocSparse(live, opts)).results[0].status).toBe('unchanged');
    expect((await backfillDocSparse(live, { ...opts, force: true })).results[0]).toMatchObject({ status: 'out_of_range', reason: 'invalid_utf8' });
  });

  for (const type of ['doc', 'wiki_doc'] as const) it(`prepares the sources after an invalid ${type} and skips it on a rerun`, async () => {
    const repo = `invalid/prepare-${type}`; const off = runtime(false);
    const wiki = type === 'wiki_doc';
    const [bad, good] = wiki ? ['Bad', 'Good'] : ['bad.md', 'good.md'];
    const sources = { [bad]: INVALID, [good]: 'good' };
    mockGitHub(repo, wiki ? {} : sources, wiki ? sources : {});
    const ids: string[] = [];
    for (const [path, binary] of Object.entries(sources)) {
      ids.push(wiki ? await wikiDocVectorId(repo, path) : await docVectorId(repo, path));
      const body = await replaced(binary, wiki);
      if (wiki) await processAndUpsertWikiDoc(off, store(), repo, path, 'md', body);
      else await processAndUpsertDoc(off, store(), repo, path, body, await blobShaOf(binary));
    }
    const badBody = await replaced(INVALID, wiki);
    const version = wiki ? await sha256Hex(badBody) : await blobShaOf(INVALID);
    const opts = { repo, type };
    const plan = await backfillDocSparse(off, opts);
    expect(plan.results.map(r => r.status)).toEqual(['out_of_range', 'success']);
    expect(await row(ids[0])).toBeNull();
    const applied = await backfillDocSparse(off, { ...opts, apply: true });
    expect(applied.results).toMatchObject([
      { status: 'out_of_range', reason: 'invalid_utf8', source_version: version, raw_bytes: null }, { status: 'success' }]);
    expect(applied.source_bytes).toBe(INVALID.length + 4);
    expect(applied.next_cursor).toBeNull();
    await expectPrefixOnly(ids[0], bad, badBody, version);
    expect((await owner(ids[1]))?.coverage).toBe('full');
    const rerun = await backfillDocSparse(off, { ...opts, apply: true });
    expect(rerun.results.map(r => r.status)).toEqual(['unchanged', 'unchanged']);
  });

  it('keeps a wrong blob version a conflict and broken base64 a retryable error', async () => {
    const { record } = await seed('invalid/errors', 'invalid-errors', 'expected');
    const opts = { repo: record.repo, type: 'doc' as const, apply: true };
    mockBlob('other\xff', record.blobSha);
    expect((await backfillDocSparse(runtime(false), opts)).results[0]).toMatchObject({ status: 'conflict', reason: 'source_version_unverified' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sha: record.blobSha, encoding: 'base64', content: '*' })));
    expect(await backfillDocSparse(runtime(false), opts)).toMatchObject({ next_cursor: 0,
      results: [{ status: 'retryable_error', reason: 'source_or_write_failed' }] });
  });

  for (const [route, expected] of Object.entries({
    cron: { requests: ['/repos/invalid/off-cron/git/trees/HEAD?recursive=1', '/repos/invalid/off-cron/contents/bad.md'], prepared: 1, batches: 0 },
    push: { requests: ['/repos/invalid/off-push/contents/bad.md'], prepared: 1, batches: 0 },
    wiki: { requests: ['/invalid/off-wiki.wiki.git/info/refs?service=git-upload-pack', '/invalid/off-wiki/wiki/_pages', '/wiki/invalid/off-wiki/Home.md'], prepared: 5, batches: 1 },
  })) it(`leaves ${route} ingest as it was while full text is off`, async () => {
    const repo = `invalid/off-${route}`; const wiki = route === 'wiki';
    const batch = vi.fn((statements: D1PreparedStatement[]) => env.DB_FTS.batch(statements)); const prepared: string[] = [];
    const live = { ...runtime(false), DB_FTS: { batch, prepare: (sql: string) => { prepared.push(sql); return env.DB_FTS.prepare(sql); } } } as unknown as Env;
    mockGitHub(repo, wiki ? {} : { 'bad.md': INVALID }, wiki ? { Home: INVALID } : {});
    if (route === 'push') await push(repo, live);
    else if (wiki) await pollWiki(repo, live, store());
    else await pollDocs(repo, live, store());
    const id = wiki ? await wikiDocVectorId(repo, 'Home') : await docVectorId(repo, 'bad.md');
    expect(await prefix(id)).toMatchObject({ content: prepareEmbeddingInput(wiki ? 'Home' : 'bad.md', await replaced(INVALID, wiki)), source_version: '' });
    expect(await row(id)).toBeNull();
    expect(prepared.filter(sql => sql.includes('doc_sparse'))).toEqual([]);
    const requests = vi.mocked(fetch).mock.calls.map(c => String(c[0]).replace(/^https:\/\/[^/]+/, ''));
    expect({ requests, prepared: prepared.length, batches: batch.mock.calls.length }).toEqual(expected);
    if (route === 'push') { await pollDocs(repo, live, store()); expect(calls('/contents/')).toHaveLength(1); }
  });

  it('keeps the exact original of a valid doc with a BOM and CRLF', async () => {
    const repo = 'invalid/valid-bom'; const binary = '\xef\xbb\xbfa\r\n\xe7\x95\x8c';
    mockGitHub(repo, { 'bad.md': binary });
    await pollDocs(repo, runtime(), store());
    const body = '\ufeffa\r\n界';
    expect(await row(await docVectorId(repo, 'bad.md'))).toMatchObject({ coverage: 'full', reason: '', raw: `bad.md\n\n${body}`,
      source_version: await blobShaOf(binary), source_hash: await blobShaOf(binary), body_hash: await sha256Hex(body) });
  });

  // Ingest drops one BOM, so a second one belongs to the prefix. The prefix ceiling cuts the filler.
  const BOM = '\xef\xbb\xbf';
  const BOM_DOC = `${BOM}headneedle\r\n${'prefix '.repeat(1400)}bomtail`;
  const ingest = async (first: string, repo: string, live: Env) => first === 'push' ? void await push(repo, live) : void await pollDocs(repo, live, store());
  const storedVersion = async (repo: string) => (await (await store().fetch(
    new Request(`http://store/doc?repo=${encodeURIComponent(repo)}&path=bad.md`))).json() as DocRecord).blobSha;
  /** The full text is the original, BOM included, and a term behind the prefix returns an excerpt of it. */
  async function expectFullText(repo: string, binary: string) {
    const id = await docVectorId(repo, 'bad.md');
    const raw = `bad.md\n\n${new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytesOf(binary))}`;
    expect(await row(id)).toMatchObject({ coverage: 'full', raw, source_version: await blobShaOf(binary), source_hash: await blobShaOf(binary) });
    for (const term of ['headneedle', 'bomtail']) {
      const found = await queryMatchedFts(env.DB_FTS, term, 10, { repo, type: 'doc' });
      expect(found.hits.map(h => h.vectorId)).toEqual([id]);
      const context = (await resolveMatchedContexts(env.DB_FTS, [id], found.sources)).get(id)?.matched_context;
      expect(context?.text).toContain(term);
      expect(context?.text).toBe(raw.slice(context!.start, context!.end));
    }
  }

  for (const [kind, binary] of [['one BOM', BOM_DOC], ['two BOMs', BOM + BOM_DOC]]) for (const first of ['cron', 'push']) {
    const name = `${kind.replace(' ', '-')}-${first}`;
    it(`indexes the same prefix of a doc with ${kind} through ${first} with full text on and off, and does not fetch it again`, async () => {
      const content = prepareEmbeddingInput('bad.md', new TextDecoder().decode(bytesOf(binary)));
      for (const enabled of [false, true]) {
        const repo = `bom/${name}-${enabled}`; const live = runtime(enabled);
        mockGitHub(repo, { 'bad.md': binary });
        await ingest(first, repo, live);
        expect((await prefix(await docVectorId(repo, 'bad.md'))).content).toBe(content);
        expect(JSON.stringify(vi.mocked(live.AI.run).mock.calls)).toContain(JSON.stringify(content));
        expect(await storedVersion(repo)).toBe(await blobShaOf(binary));
        vi.mocked(fetch).mockClear();
        await pollDocs(repo, live, store());
        expect(vi.mocked(fetch).mock.calls).toHaveLength(1);
        expect(live.AI.run).toHaveBeenCalledTimes(1);
        if (enabled) await expectFullText(repo, binary);
      }
    });

    it(`prepares a doc with ${kind} that ${first} ingested while full text was off`, async () => {
      const repo = `bom/prepare-${name}`; const off = runtime(false);
      const id = await docVectorId(repo, 'bad.md');
      mockGitHub(repo, { 'bad.md': binary });
      await ingest(first, repo, off);
      const { content } = await prefix(id);
      const opts = { repo, type: 'doc' as const, apply: true };
      expect(await backfillDocSparse(off, opts)).toMatchObject({ source_bytes: binary.length, results: [{ status: 'success' }] });
      expect(await prefix(id)).toMatchObject({ content, source_version: await blobShaOf(binary) });
      await expectFullText(repo, binary);
      expect((await backfillDocSparse(off, opts)).results[0].status).toBe('unchanged');
    });
  }
});

describe('a valid wiki page with a BOM', () => {
  it('is prepared under the version cron recorded', async () => {
    const repo = 'invalid/wiki-bom'; const text = '\ufeffa\r\n界';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('.wiki.git/info/refs') ? new Response('refs')
      : url.endsWith('/wiki/_pages') ? new Response(`<a href="/${repo}/wiki/Home">Home</a>`) : new Response(new TextEncoder().encode(text))));
    await pollWiki(repo, runtime(false), store());
    const result = await backfillDocSparse(runtime(false), { repo, type: 'wiki_doc', apply: true });
    expect(result.results[0].status).toBe('success');
    expect((await owner(await wikiDocVectorId(repo, 'Home')))?.raw).toBe(`Home\n\n${await new Response(new TextEncoder().encode(text)).text()}`);
  });
});

describe('cursor of the operator backfill', () => {
  const repoRows = async (repo: string) => (await env.DB_FTS.prepare('SELECT rowid AS rid, vector_id FROM search_docs WHERE repo=? ORDER BY rowid')
    .bind(repo).all<{ rid: number; vector_id: string }>()).results;
  const blobs = (bodies: Record<string, string>) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const sha = url.split('/').pop()!;
    return sha in bodies ? Response.json({ sha, encoding: 'base64', content: btoa(bodies[sha]) }) : new Response('missing', { status: 404 });
  }));

  it('judges a prepared source again with force=true', async () => {
    const { record } = await seed('cursor/force', 'cursor-force', 'forced');
    blobs({ [record.blobSha]: 'forced' });
    const opts = { repo: record.repo, type: 'doc' as const, apply: true };
    await backfillDocSparse(runtime(false), opts);
    // Stand in for a judgment made under older limits.
    await env.DB_FTS.prepare("UPDATE doc_sparse_sources SET coverage='out_of_range', reason='raw_bytes', raw=NULL, segmented=NULL WHERE vector_id='cursor-force'").run();
    vi.mocked(fetch).mockClear();
    expect((await backfillDocSparse(runtime(false), opts)).results[0].status).toBe('unchanged');
    expect(fetch).not.toHaveBeenCalled();
    expect((await backfillDocSparse(runtime(false), { ...opts, force: true })).results[0].status).toBe('success');
    expect(await owner('cursor-force')).toMatchObject({ coverage: 'full', raw: 'a.md\n\nforced' });
  });

  for (const [kind, status, reason] of [['store-missing', 'missing', 'store_missing'], ['source-missing', 'missing', 'source_missing'],
    ['conflict', 'conflict', 'store_prefix_version']]) it(`moves past a ${kind} source to the next one`, async () => {
    const repo = `cursor/${kind}`;
    const first = await seed(repo, `cursor-${kind}-1`, 'first', false, 'first.md');
    const second = await seed(repo, `cursor-${kind}-2`, 'second', false, 'second.md');
    blobs({ [second.record.blobSha]: 'second', ...(kind === 'source-missing' ? {} : { [first.record.blobSha]: 'first' }) });
    if (kind === 'store-missing') await store().fetch(new Request(`http://store/doc?repo=${encodeURIComponent(repo)}&path=first.md`, { method: 'DELETE' }));
    if (kind === 'conflict') await store().fetch(new Request('http://store/upsert-doc', { method: 'POST',
      body: JSON.stringify({ ...first.record, updatedAt: '2026-10-14T00:00:00Z' }) }));
    const [{ rid }] = await repoRows(repo);
    const opts = { repo, type: 'doc' as const, apply: true };
    // Alone in its call, the source still hands over a cursor that lies behind it.
    const alone = await backfillDocSparse(runtime(false), { ...opts, limit: 1 });
    expect(alone.results).toMatchObject([{ status, reason }]);
    expect(alone.next_cursor).toBe(rid);
    expect((await backfillDocSparse(runtime(false), opts)).results.map(r => r.status)).toEqual([status, 'success']);
    expect((await owner(second.row.vectorId))?.coverage).toBe('full');
  });

  it('moves past a source that does not fit the initial budget and stops fetching', async () => {
    const repo = 'cursor/oversize';
    const first = await seed(repo, 'cursor-oversize-1', 'x'.repeat(50), false, 'first.md');
    const second = await seed(repo, 'cursor-oversize-2', 'second', false, 'second.md');
    blobs({ [first.record.blobSha]: 'x'.repeat(50), [second.record.blobSha]: 'second' });
    const [{ rid }] = await repoRows(repo);
    const opts = { repo, type: 'doc' as const, apply: true, maxBytes: 10 };
    const stopped = await backfillDocSparse(runtime(false), opts);
    expect(stopped).toMatchObject({ next_cursor: rid, budget_exhausted: true, source_bytes: 0,
      results: [{ status: 'conflict', reason: 'source_byte_limit_unverified' }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const resumed = await backfillDocSparse(runtime(false), { ...opts, cursor: stopped.next_cursor! });
    expect(resumed.results).toMatchObject([{ vector_id: second.row.vectorId, status: 'success' }]);
  });
});
