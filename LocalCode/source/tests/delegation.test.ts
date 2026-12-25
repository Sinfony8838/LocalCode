import { mkdtemp, symlink, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DelegationController, SourceEvidence, resolveDelegationPolicy } from '../src/agent/delegation.js';
import { createExploreSubagentTools } from '../src/agent/engine.js';
import { createWorkspaceTools, type WorkspaceToolContext } from '../src/agent/tools.js';
import { workspaceContext } from '../src/core/workspace-context.js';

let root: string;
let ctx: WorkspaceToolContext;
const input = { question: 'Where is total?', scopePath: 'src' };
const signal = new AbortController().signal;
beforeEach(async () => {
  // Windows runners can expose the temp root through an 8.3 alias.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'localcode-delegation-')));
  const workspace = workspaceContext(path.join(root, 'project'), path.join(root, 'data'));
  await mkdir(path.join(workspace.projectPath, 'src'), { recursive: true });
  await mkdir(workspace.dataDir);
  await writeFile(path.join(workspace.projectPath, 'src', 'sum.ts'), 'export function total() {\n  return 3;\n}\n');
  ctx = { ...workspace, sessionId: 'session', runId: 'unit', approvalMode: 'full', evaluation: true,
    emit() {}, requestApproval: async () => true, maxResultChars: 4000 };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function invokeTool(context: WorkspaceToolContext, tool: string, args: Record<string, unknown>) {
  const definition = createWorkspaceTools(context).find(entry => entry.name === tool)!;
  return definition.execute('id', args, signal, undefined, {} as never);
}

describe('evaluation capabilities', () => {
  it('enforces the requested subtree before reading, including with full access', async () => {
    const tools = createExploreSubagentTools({ ...ctx, evaluation: false }, 'src');
    const list = tools.find(tool => tool.name === 'list_files')!;
    for (const args of [{}, {path:'src2'}, {path:'src/../src'}, {path:'attachment:demo'}, {path:ctx.projectPath}]) {
      await expect(list.execute('id', args, signal, undefined, {} as never)).rejects.toThrow();
    }
    const result = await list.execute('id', {path:'src'}, signal, undefined, {} as never);
    expect(JSON.stringify(result.content)).toContain('sum.ts');
  });

  it('keeps sibling directory junctions out of nested investigation and enumeration', async () => {
    const sibling = path.join(ctx.projectPath,'internal');
    await mkdir(sibling);
    await writeFile(path.join(sibling,'restricted.ts'),'private_marker');
    await symlink(sibling,path.join(ctx.projectPath,'src','pointer'),'junction');
    const tools = createExploreSubagentTools(ctx,'src');
    for (const [name,args] of [['list_files',{path:'src',recursive:true}],
      ['search',{path:'src',query:'private_marker'}]] as const) {
      const out = await tools.find(t=>t.name===name)!.execute('id', args, signal, undefined, {} as never);
      expect(JSON.stringify(out.content)).not.toMatch(/pointer|restricted|private_marker/);
    }
    await expect(tools.find(t=>t.name==='read_file')!.execute('id',
      {path:'src/pointer/restricted.ts'},signal,undefined,{} as never)).rejects.toThrow();
  });

  it('does not translate a nonproject investigation into a root investigation', async () => {
    const exploreCodebase = vi.fn(async ()=>'unused');
    for (const scopePath of [root,'attachment:demo']) {
      await expect(invokeTool({...ctx,evaluation:false,exploreCodebase},'explore_codebase',
        {scopePath,question:'check'})).rejects.toThrow();
    }
    expect(exploreCodebase).not.toHaveBeenCalled();
  });

  it('does not label a late native summary as a completed investigation', async () => {
    const log = vi.fn();
    const native = new DelegationController('native',ctx,log,1);
    await expect(native.explore(input,10,signal,async () => {
      await new Promise(resolve=>setTimeout(resolve,20));
      return 'late';
    })).rejects.toMatchObject({name:'TimeoutError'});
    expect(log).toHaveBeenCalledWith('delegation_end',expect.objectContaining({status:'failed',reason:'timeout'}));
  });

  it('recognizes a changed line in scope, ignoring identical and unrelated reads', () => {
    const evidence = new SourceEvidence();
    evidence.observe('src/a', 1, 'before');
    const version = evidence.version('src');
    evidence.observe('src/a', 1, 'before');
    evidence.observe('other/a', 2, 'elsewhere');
    expect(evidence.version('src')).toBe(version);
    evidence.observe('src/a', 1, 'after');
    expect(evidence.version('src')).toBeGreaterThan(version);
    expect(evidence.count('src')).toBe(1);
  });
  it('keeps native as default and gives explicit policy priority over environment', () => {
    vi.stubEnv('LOCALCODE_DELEGATION_POLICY', undefined);
    expect(resolveDelegationPolicy()).toBe('native');
    vi.stubEnv('LOCALCODE_DELEGATION_POLICY', 'gated');
    expect(resolveDelegationPolicy()).toBe('gated');
    expect(resolveDelegationPolicy('native')).toBe('native');
    expect(resolveDelegationPolicy('solo')).toBe('solo');
  });

  it('removes both delegation paths for solo; a child cannot delegate, write or run commands', () => {
    const solo = { ...ctx, delegationPolicy: 'solo' as const };
    for (const context of [solo, { ...solo, exploreCodebase: async () => 'unexpected' }, { ...solo, evaluation: false }]) {
      expect(createWorkspaceTools(context).map(t => t.name)).not.toContain('explore_codebase');
    }
    expect(createWorkspaceTools(solo).map(t => t.name).sort()).toEqual(
      ['edit_file', 'list_files', 'read_file', 'read_outline', 'search', 'write_file']);
    expect(createExploreSubagentTools({ ...ctx, exploreCodebase: async () => 'unexpected' }).map(t => t.name).sort())
      .toEqual(['list_files', 'read_file', 'read_outline', 'search']);
  });

  it('blocks absolute paths, attachments and escapes even with full approval', async () => {
    const outside = path.join(root, 'outside.txt');
    await writeFile(outside, 'private');
    for (const resource of [outside, '../outside.txt', 'attachment:test', '//host/share/a.txt']) {
      await expect(invokeTool(ctx, 'read_file', { path: resource })).rejects.toThrow();
      await expect(invokeTool(ctx, 'write_file', { path: resource, content: 'replacement' })).rejects.toThrow();
      await expect(invokeTool(ctx, 'search', { path: resource, query: 'private' })).rejects.toThrow();
    }
    expect(await readFile(outside, 'utf8')).toBe('private');
    await invokeTool(ctx, 'edit_file', { path: 'src/sum.ts', oldText: 'return 3;', newText: 'return 4;' });
    expect(await readFile(path.join(ctx.projectPath, 'src/sum.ts'), 'utf8')).toContain('return 4;');
  });
});

describe('gated delegation', () => {
  it('reserves six child actions and two parent actions, blocks repeats until new evidence in scope', async () => {
    const telemetry = vi.fn();
    const gate = new DelegationController('gated', ctx, telemetry);
    const delegate = vi.fn(async () => '');
    await gate.explore(input, 7, signal, delegate);
    expect(delegate).not.toHaveBeenCalled();
    await gate.explore(input, 8, signal, delegate);
    gate.evidence.observe('other/sum.ts', 1, 'irrelevant');
    await gate.explore({ ...input, question: ' where   is TOTAL！ ' }, 12, signal, delegate);
    gate.evidence.observe('src/sum.ts', 1, 'new clue');
    await gate.explore(input, 11, signal, delegate);
    gate.evidence.observe('src/sum.ts', 1, 'new clue');
    await gate.explore(input, 10, signal, delegate);
    expect(delegate).toHaveBeenCalledTimes(2);
    expect(telemetry.mock.calls.filter(([type]) => type === 'delegation_decision').map(([, data]) => data.reason))
      .toEqual(['tool_budget', 'new_question', 'duplicate', 'new_evidence', 'duplicate']);
    expect(JSON.stringify(telemetry.mock.calls)).not.toContain('sum.ts');
  });

  it.each([
    ['read_file', { path: 'src/sum.ts', maxLines: 1 }],
    ['read_outline', { path: 'src/sum.ts' }],
    ['search', { query: 'total', path: 'src', contextLines: 1 }],
  ] as const)('verifies only actual lines shown through %s and rejects stale evidence', async (tool, args) => {
    const evidence = new SourceEvidence();
    await invokeTool({ ...ctx, observeSource: evidence.observe }, tool, args);
    const check = (text: string, scope = 'src') => evidence.check(text, scope, ctx, signal);
    await expect(check('defined at src/sum.ts:1。')).resolves.toEqual({ citationCount: 1, verifiedCount: 1 });
    await expect(check('src/sum.ts:1', 'other')).resolves.toMatchObject({ verifiedCount: 0 });
    await expect(check('src/sum.ts:3')).resolves.toMatchObject({ verifiedCount: 0 });
    await expect(check('../src/sum.ts:1')).resolves.toMatchObject({ verifiedCount: 0 });
    await writeFile(path.join(ctx.projectPath, 'src/sum.ts'), 'changed');
    await expect(check('src/sum.ts:1')).resolves.toMatchObject({ verifiedCount: 0 });
  });

  it('never treats a truncated line or a path inside a source line as observed evidence', async () => {
    await writeFile(path.join(ctx.projectPath, 'fake.txt'), 'src/sum.ts:1\n' + 'x'.repeat(900));
    const evidence = new SourceEvidence();
    await invokeTool({ ...ctx, observeSource: evidence.observe, maxResultChars: 180 }, 'read_file', { path: 'fake.txt' });
    expect(await evidence.check('fake.txt:1 fake.txt:2 src/sum.ts:1', '', ctx, signal))
      .toEqual({ citationCount: 3, verifiedCount: 1 });
  });

  it('classifies a shared investigation deadline separately from a user abort', async () => {
    const telemetry = vi.fn();
    const gate = new DelegationController('gated', ctx, telemetry);
    const deadline = new AbortController();
    const result = await gate.explore(input, 10, deadline.signal, async () => {
      deadline.abort(new DOMException('shared deadline', 'TimeoutError'));
      return 'late';
    }, 'p1', 'system');
    expect(result).not.toContain('late');
    expect(telemetry).toHaveBeenCalledWith('delegation_end', expect.objectContaining({status:'fallback',reason:'timeout'}));
  });

  it('drops an unsupported child conclusion, falls back on timeout, and propagates parent cancellation', async () => {
    const telemetry = vi.fn();
    const gate = new DelegationController('gated', ctx, telemetry);
    const answer = await gate.explore(input, 10, signal, async ({ evidence }) => {
      evidence.observe('src/sum.ts', 1, 'export function total() {');
      return 'bad conclusion src/sum.ts:1 fake.ts:3';
    });
    expect(answer).not.toContain('bad conclusion');
    expect(telemetry).toHaveBeenCalledWith('delegation_end', expect.objectContaining({
      status: 'fallback', reason: 'invalid_citation', citationCount: 2, verifiedCount: 1,
    }));
    const timeout = new DelegationController('gated', ctx, telemetry, 1);
    await timeout.explore(input, 10, signal, async child => {
      await new Promise(resolve => setTimeout(resolve, 15));
      child.signal.throwIfAborted();
      return 'late';
    });
    expect(telemetry).toHaveBeenCalledWith('delegation_end', expect.objectContaining({ status: 'fallback', reason: 'timeout' }));
    const controller = new AbortController();
    await expect(gate.explore({ ...input, question: 'New question' }, 10, controller.signal, async () => {
      controller.abort();
      return 'ignore cancellation';
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(telemetry).toHaveBeenCalledWith('delegation_end', expect.objectContaining({ status: 'cancelled' }));
  });
});
