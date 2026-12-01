import { describe, it, expect, vi } from 'vitest';
import { rememberResult } from './memory-api.js';
import type { Env } from './types.js';
vi.mock('agents/mcp/server', () => ({ getMcpAuthContext: () => ({props:{githubUserId:9263}}) }));
const row = (identity: string) => ({repo:'synthetic/unit',type:'wiki_doc',wiki_path:identity,updated_at:'2026-01-01T00:00:00Z'});
function fixture() {
  const saved: any[] = [];
  const env = { ISSUE_STORE:{idFromName:() => 'global',get:() => ({ fetch:async (r: Request) => {
    const data = await r.json() as any; saved.push(data.args);
    return Response.json({trace_id:'synthetic-trace',timestamp:'2026-01-01T00:00:00Z',policy:{},sources:data.args.sources.map((s: any) => ({...s,activation:{retrieved:0.1,usage:0,total:0.1,updated_at:'2026-01-01T00:00:00Z'}}))});
  }})} } as unknown as Env;
  return {env,saved};
}
describe('graph path verification per edge kind (#316)', () => {
  const at = '2026-01-01T00:00:00Z'; const R = 'synthetic/unit', O = 'synthetic/other';
  const issue = (repo: string, number: number, type = 'issue') => ({repo,type,number,doc_path:'',updated_at:at});
  const page = (slug: string, repo = R) => ({repo,type:'wiki_doc',number:0,doc_path:slug,updated_at:at});
  const edge = (src: string, dst: string, kind: string, repo = R) => ({repo,src,dst,kind});
  const savedPath = async (path: any[], nodes: any[]) => {
    const {env,saved} = fixture();
    const result = await rememberResult(env,{count:0,mode:'search',results:[],graph_results:[{...issue(R,999),graph_path:path,memory_graph_nodes:nodes}]},{});
    const kept = saved[0].sources[0].path;
    expect(result.graph_results[0].graph_feedback_available).toBe(kept.length ? undefined : false);
    expect(result.memory_recording.excluded_graph_paths).toBe(kept.length ? 0 : 1);
    return kept;
  };
  it.each(['similar','previously-solved','failed-approach','supersedes','depends-on'])('keeps a verified %s edge in both traversal directions', async kind => {
    const path = [edge(`${R}#1`,`${R}#2`,kind)];
    expect(await savedPath(path,[issue(R,1),issue(R,2,'pull_request')])).toEqual(path);
    expect(await savedPath(path,[issue(R,2,'pull_request'),issue(R,1)])).toEqual(path);
  });
  it('keeps a cross-repository edge, and a two-hop path through it', async () => {
    const cross = edge(`${R}#1`,`${O}#2`,'depends-on'); const next = edge(`${O}#2`,`${O}#3`,'similar',O);
    expect(await savedPath([cross],[issue(R,1),issue(O,2)])).toEqual([cross]);
    expect(await savedPath([cross],[issue(O,2),issue(R,1)])).toEqual([cross]);
    expect(await savedPath([cross,next],[issue(R,1),issue(O,2),issue(O,3)])).toEqual([cross,next]);
  });
  it('excludes the whole path when only one of its edges is verified', async () => {
    const path = [edge(`${R}#1`,`${R}#2`,'similar'),edge(`${R}#2`,`${R}#3`,'similar')];
    expect(await savedPath(path,[issue(R,1),issue(R,2),issue(R,4)])).toEqual([]);
  });
  it.each([
    ['another number',edge(`${R}#1`,`${R}#2`,'similar'),[issue(R,1),issue(R,3)]],
    ['another repository',edge(`${R}#1`,`${R}#2`,'similar'),[issue(R,1),issue(O,2)]],
    ['src outside the edge repository',edge(`${O}#1`,`${R}#2`,'similar'),[issue(O,1),issue(R,2)]],
    ['a comment on the issue',edge(`${R}#1`,`${R}#2`,'similar'),[issue(R,1),{...issue(R,2,'issue_comment'),comment_id:5}]],
    ['a dangling node',edge(`${R}#1`,`${R}#2`,'similar'),[issue(R,1),null]],
    ['an unversioned node',edge(`${R}#1`,`${R}#2`,'similar'),[issue(R,1),{...issue(R,2),updated_at:''}]],
    ['an unknown kind',edge(`${R}#1`,`${R}#2`,'relates'),[issue(R,1),issue(R,2)]],
    ['a mention between issues',edge(`${R}#1`,`${R}#2`,'mention'),[issue(R,1),issue(R,2)]],
    ['a relation between wiki pages',edge('a','b','similar'),[page('a'),page('b')]],
    ['a mention across repositories',edge('a','b','mention'),[page('a'),page('b',O)]],
  ])('excludes %s', async (_name,path,nodes) => { expect(await savedPath([path],nodes as any[])).toEqual([]); });
  it('still keeps a wiki mention edge', async () => {
    const path = [edge('a','b','mention')];
    expect(await savedPath(path,[page('b'),page('a')])).toEqual(path);
  });
});
describe('source-level memory failure classification', () => {
  it('handles mixed axes and folded members independently, including invalid live versions', async () => {
    const {env,saved} = fixture();
    const bad = {repo:'synthetic/unit',type:'pr_review',number:1,review_id:0,updated_at:'2026-01-01T00:00:00Z'};
    const payload = {count:1,mode:'search',results:[{...bad,same_entity:{others:[row('good-fold')]}}],graph_results:[{...row('good-graph'),same_entity:{others:[{...row('bad-live'),content_source:'github_live',content_version:'invalid'}]}}]};
    const result = await rememberResult(env,payload,{query:'synthetic'});
    expect(result.memory_recording).toMatchObject({status:'partial',recorded_sources:2,excluded_sources:2,exclusions:[{location:'results[0]',reason:'canonical_identity_unavailable'},{location:'graph_results[0].same_entity.others[0]',reason:'live_version_unavailable'}]});
    expect(result.results[0].source_id).toBeUndefined(); expect(result.results[0].same_entity.others[0].source_id).toBeTruthy();
    expect(saved[0].sources).toHaveLength(2); expect(saved[0].settings.memory_recording).toEqual(result.memory_recording);
    expect(saved[0].settings.results).toBeUndefined(); expect(saved[0].settings.graph_results).toBeUndefined();
  });
  it('does not classify an unexpected processing exception as an excluded source', async () => {
    const {env,saved} = fixture(); const bad = {...row('unexpected'),get updated_at(): string {throw new Error('Synthetic unexpected exception');}};
    const result = await rememberResult(env,{count:2,mode:'fetch',results:[row('valid'),bad]},{});
    expect(result.memory_error).toBe('memory_save_failed'); expect(result.memory_recording).toBeUndefined();
    expect(result.trace_id).toBeUndefined(); expect(result.feedback_available).toBe(false); expect(saved).toEqual([]);
  });
});
