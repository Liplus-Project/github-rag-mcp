import { describe, it, expect, vi, beforeAll } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { handleWebhook } from './webhook.js';
import { issueCommentVectorId, prReviewCommentVectorId, prReviewVectorId, releaseVectorId, vectorId } from './pipeline/vector-id.js';
import { upsertFtsRow } from './fts.js';
import { indexIssueEdges } from './graph.js';
import type { Env, VectorMetadata } from './types.js';

/**
 * Deletion deliveries on every event that has one (webhook-ingestion R-5): each surface
 * is failed in turn, then the same delivery is sent again. D1 and the IssueStore Durable
 * Object are real; Vectorize has no local emulation and is an in-memory stand-in.
 */
vi.mock('./github-ip.js', () => ({ isGitHubWebhookIP: async () => true }));
beforeAll(() => applyD1Migrations(env.DB_FTS, env.TEST_MIGRATIONS));
const timestamp = '2026-01-01T00:00:00Z';
const secret = 'synthetic-signature-test';
type Json = Record<string, unknown>;

async function deliver(event: string, payload: Json, bindings: Env) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))), (b) => b.toString(16).padStart(2, '0')).join('');
  return handleWebhook(new Request('https://synthetic.example/webhook', { method: 'POST', body, headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': 'sha256=' + signature } }), bindings);
}

const dates = { createdAt: timestamp, updatedAt: timestamp };
const issueRecord = (type: string) => ({ number: 1428, type, state: 'open', title: 'synthetic', labels: [], milestone: '', assignees: [], bodyHash: 'synthetic', ...dates });
const child = { number: 1428, author: 'synthetic', bodyHash: 'synthetic', ...dates };

interface Kind {
  event: string;
  action: string;
  type: VectorMetadata['type'];
  /** Whether the item has relationship edges. */
  edges: boolean;
  /** Item fields of the 202 answer. */
  fields: Json;
  payload: Json;
  id: (repo: string) => Promise<string>;
  /** Store path that seeds the record, the record, and the path and key that read it back. */
  upsert: string;
  record: Json;
  read: string;
  key: Record<string, string>;
}

const kinds: Kind[] = [
  {
    event: 'issues', action: 'deleted', type: 'issue', edges: true, fields: { number: 1428 },
    payload: { issue: { number: 1428 } }, id: (repo: string) => vectorId(repo, 1428),
    upsert: 'upsert', record: issueRecord('issue'), read: 'issue', key: { number: '1428' },
  },
  {
    event: 'pull_request', action: 'deleted', type: 'pull_request', edges: true, fields: { number: 1428 },
    payload: { pull_request: { number: 1428 } }, id: (repo: string) => vectorId(repo, 1428),
    upsert: 'upsert', record: issueRecord('pull_request'), read: 'issue', key: { number: '1428' },
  },
  {
    // A tag that needs escaping in the store URL.
    event: 'release', action: 'deleted', type: 'release', edges: false, fields: { tagName: 'rel/v1.0+a&b' },
    payload: { release: { tag_name: 'rel/v1.0+a&b' } }, id: (repo: string) => releaseVectorId(repo, 'rel/v1.0+a&b'),
    upsert: 'upsert-release', record: { tagName: 'rel/v1.0+a&b', name: 'synthetic', body: 'synthetic', prerelease: false, bodyHash: 'synthetic', createdAt: timestamp, publishedAt: timestamp },
    read: 'release', key: { tag_name: 'rel/v1.0+a&b' },
  },
  {
    event: 'issue_comment', action: 'deleted', type: 'issue_comment', edges: false, fields: { number: 1428, commentId: 263 },
    payload: { issue: { number: 1428 }, comment: { id: 263 } }, id: (repo: string) => issueCommentVectorId(repo, 263),
    upsert: 'upsert-comment', record: { ...child, commentId: 263 }, read: 'comment', key: { comment_id: '263' },
  },
  {
    event: 'pull_request_review', action: 'dismissed', type: 'pr_review', edges: false, fields: { number: 1428, reviewId: 263 },
    payload: { pull_request: { number: 1428 }, review: { id: 263 } }, id: (repo: string) => prReviewVectorId(repo, 263),
    upsert: 'upsert-review', record: { ...child, reviewId: 263, state: 'approved', submittedAt: timestamp }, read: 'review', key: { review_id: '263' },
  },
  {
    event: 'pull_request_review_comment', action: 'deleted', type: 'pr_review_comment', edges: false, fields: { number: 1428, commentId: 263 },
    payload: { pull_request: { number: 1428 }, comment: { id: 263 } }, id: (repo: string) => prReviewCommentVectorId(repo, 263),
    upsert: 'upsert-review-comment', record: { ...child, commentId: 263, filePath: 'src/a.ts', line: 1, commitId: 'synthetic' }, read: 'review-comment', key: { comment_id: '263' },
  },
];

const cases = kinds.flatMap((kind) =>
  ['vector', 'fts', ...(kind.edges ? ['edges'] : []), 'store-response', 'store-throw', 'none'].map((failure) => ({ ...kind, failure })));

describe('deletion keeps the record until every index surface is gone', () => {
  it.each(cases)('$event: handles $failure and explicit redelivery', async ({ failure, ...kind }) => {
    const repo = `synthetic/delete-${kind.event}-${failure}`;
    const vid = await kind.id(repo);
    const store = env.ISSUE_STORE.get(env.ISSUE_STORE.idFromName(crypto.randomUUID()));
    const seeded = await store.fetch(new Request(`http://store/${kind.upsert}`, { method: 'POST', body: JSON.stringify({ repo, ...kind.record }) }));
    expect(seeded.status).toBe(200);
    await upsertFtsRow(env.DB_FTS, { vectorId: vid, repo, type: kind.type, state: 'active', labels: '', milestone: '', assignees: '', updatedAt: timestamp, content: 'Synthetic indexed item' });
    if (kind.edges) {
      await indexIssueEdges(env.DB_FTS, repo, 1428, '## Related Issues\n- similar: #2');
      await indexIssueEdges(env.DB_FTS, repo, 3, '## Related Issues\n- similar: #1428');
    }
    const vectors = new Set([vid]);

    let failing = true;
    const fails = (surface: string) => failing && failure === surface;
    const bindings = {
      GITHUB_WEBHOOK_SECRET: secret,
      VECTORIZE: { deleteByIds: async (ids: string[]) => { if (fails('vector')) throw new Error('Synthetic vector failure'); for (const id of ids) vectors.delete(id); } },
      DB_FTS: { prepare: (query: string) => {
        if (fails('fts') && query.includes('search_docs')) throw new Error('Synthetic FTS failure');
        if (fails('edges') && query.includes('doc_edges')) throw new Error('Synthetic edge failure');
        return env.DB_FTS.prepare(query);
      } },
      ISSUE_STORE: { idFromName: () => 'synthetic', get: () => ({ fetch: async (r: Request) => {
        if (fails('store-response')) return new Response('failed', { status: 503 });
        if (fails('store-throw')) throw new Error('Synthetic store failure');
        return store.fetch(r);
      } }) },
    } as unknown as Env;
    const send = () => deliver(kind.event, { action: kind.action, repository: { full_name: repo }, ...kind.payload }, bindings);

    const count = async (sql: string, ...values: string[]) =>
      (await env.DB_FTS.prepare(sql).bind(...values).first<{ n: number }>())!.n;
    /** What is left of the item on each surface. */
    const left = async () => ({
      vector: vectors.size,
      fts: await count('SELECT COUNT(*) AS n FROM search_docs WHERE vector_id = ?', vid),
      edges: await count('SELECT COUNT(*) AS n FROM doc_edges WHERE src_vector_id = ? OR dst_vector_id = ?', vid, vid),
      record: (await store.fetch(new Request(`http://store/${kind.read}?${new URLSearchParams({ repo, ...kind.key })}`))).status,
    });
    const gone = { vector: 0, fts: 0, edges: 0, record: 404 };
    const deleted = { received: true, event: kind.event, action: kind.action, repo, ...kind.fields, result: 'deleted' };
    expect(await left()).toEqual({ vector: 1, fts: 1, edges: kind.edges ? 2 : 0, record: 200 });

    if (failure !== 'none') {
      const partial = await send();
      expect(partial.status).toBe(503);
      expect(await partial.json()).toEqual({
        received: true, event: kind.event, action: kind.action, result: 'partial_delete',
        ...(failure.startsWith('store') ? {} : { canonical_retained: true }),
      });
      // Only the failed surface is left, and the record with it.
      expect(await left()).toEqual({
        vector: failure === 'vector' ? 1 : 0, fts: failure === 'fts' ? 1 : 0, edges: failure === 'edges' ? 2 : 0, record: 200,
      });
      failing = false;
    }

    // The second round deletes what is already gone.
    for (const _ of [1, 2]) {
      const response = await send();
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual(deleted);
      expect(await left()).toEqual(gone);
    }
  });
});
