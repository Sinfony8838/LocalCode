import { workspaceContext } from '../src/core/workspace-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recoverInterruptedWrites } from '../src/core/workspace';
import type { ToolRecord } from '../src/shared/contracts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorkspaceTools } from '../src/agent/tools.js';
import { getChanges, listWorkspaceFiles, MAX_FILE_BYTES, readWorkspaceFile, readWorkspaceText, resolveWorkspacePath, undoChange, previewChangeCheckpoint, checkpointChange, writeWorkspaceText } from '../src/core/workspace.js';
import { beginRunChanges, finishRunChanges } from '../src/core/run-changes.js';

const testBase = path.resolve('tests');
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== testBase || !path.basename(root).startsWith('.workspace-')) throw new Error('Unexpected test cleanup target');
    await fs.rm(root, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(testBase, '.workspace-')); roots.push(root);
  const projectPath = path.join(root, 'project'); const dataDir = path.join(root, 'data'); const outside = path.join(root, 'outside');
  await Promise.all([fs.mkdir(projectPath), fs.mkdir(outside)]);
  const context = { ...workspaceContext(projectPath, dataDir), sessionId: 'test-session', runId: 'run-one' };
  const write = (relativePath: string, content: string, expectedText?: string) => writeWorkspaceText({ ...context, relativePath, content, expectedText });
  return { ...context, root, outside, write };
}

describe('workspace containment', () => {
  it('rejects traversal, absolute paths, ADS, reserved names and .git before writing', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.outside, 'keep.txt'), 'outside');
    for (const invalid of ['../outside/keep.txt', '..\\outside\\keep.txt', f.outside, 'C:\\any.txt', '\\\\server\\share', 'keep.txt:stream', '.git/config', 'NUL.txt', 'name.']) {
      await expect(f.write(invalid, 'BAD')).rejects.toThrow();
    }
    expect(await fs.readFile(path.join(f.outside, 'keep.txt'), 'utf8')).toBe('outside');
    expect(await getChanges(f, f.sessionId)).toEqual([]);
  });

  it('rejects outside junctions, including a dangling junction used as a new-file parent', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.outside, 'keep.txt'), 'outside');
    await fs.symlink(f.outside, path.join(f.projectPath, 'escape'), 'junction');
    await expect(readWorkspaceText(f, 'escape/keep.txt')).rejects.toThrow(/链接/);
    await expect(f.write('escape/keep.txt', 'BAD')).rejects.toThrow(/链接/);
    await expect(f.write('escape/new/deep.txt', 'BAD')).rejects.toThrow(/链接/);
    const absentOutside = path.join(f.root, 'not-created-outside');
    await fs.symlink(absentOutside, path.join(f.projectPath, 'dangling'), 'junction');
    await expect(f.write('dangling/new.txt', 'BAD')).rejects.toThrow(/链接/);
    await expect(fs.stat(absentOutside)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listWorkspaceFiles(f)).toEqual([]);
    expect(await fs.readFile(path.join(f.outside, 'keep.txt'), 'utf8')).toBe('outside');
  });

  it('refuses hard-linked writes and links into .git', async () => {
    const f = await fixture(); const outsideFile = path.join(f.outside, 'keep.txt');
    await fs.writeFile(outsideFile, 'outside'); await fs.link(outsideFile, path.join(f.projectPath, 'linked.txt'));
    await expect(f.write('linked.txt', 'BAD')).rejects.toThrow(/硬链接/);
    await fs.mkdir(path.join(f.projectPath, '.git')); await fs.writeFile(path.join(f.projectPath, '.git/config'), 'git');
    await fs.symlink(path.join(f.projectPath, '.git'), path.join(f.projectPath, 'alias'), 'junction');
    await expect(readWorkspaceText(f, 'alias/config')).rejects.toThrow(/\.git/);
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('outside');
  });

  it('excludes dependencies, model weights and .env from bulk browsing', async () => {
    const f = await fixture();
    for (const name of ['node_modules', '.git', 'models', 'runtime']) await fs.mkdir(path.join(f.projectPath, name));
    await fs.writeFile(path.join(f.projectPath, '.env'), 'secret');
    await fs.writeFile(path.join(f.projectPath, 'hello.ts'), 'export const hello = 1;');
    expect((await listWorkspaceFiles(f)).map(e => e.path)).toEqual(['hello.ts']);
    expect((await resolveWorkspacePath(f, '', { directory: true })).absolute).toBe(await fs.realpath(f.projectPath));
  });

  it('rejects binary, invalid UTF-8 and oversized source files without mutation', async () => {
    const f = await fixture();
    for (const [name, bytes] of [['binary', Buffer.from([1, 0, 3])], ['invalid', Buffer.from([0xff, 0xfe])], ['large', Buffer.alloc(MAX_FILE_BYTES + 1, 65)]] as const) {
      await fs.writeFile(path.join(f.projectPath, name), bytes);
      await expect(readWorkspaceFile(f, name)).rejects.toThrow();
      await expect(f.write(name, 'BAD')).rejects.toThrow();
      expect((await fs.readFile(path.join(f.projectPath, name))).equals(bytes)).toBe(true);
    }
  });
});

describe('journal and safe undo', () => {
  async function interrupted(phase: 'prepared' | 'replacing' | 'applied') {
    const f = await fixture(), relativePath = 'code.ts';
    const target = path.join(f.projectPath, relativePath);
    const journal = path.join(f.dataDir, 'changes', f.sessionId, 'index.json');
    const tool = (id: string): ToolRecord => ({ id, runId:f.runId, name:'edit_file', args:{path:relativePath}, status:'failed', createdAt:'' });
    const calls = [tool('first'),tool('second')];
    calls[0].status='completed';
    await fs.writeFile(target, 'A');
    await writeWorkspaceText({...f,relativePath,toolCallId:'first',content:'B'});
    const invoke = (authorize: (file:string)=>Promise<void> = async()=>{}) => recoverInterruptedWrites(f,f.sessionId,[f.runId],calls,()=>{},authorize);
    const rename = fs.rename;
    // Keep the exact persisted intent, bypassing the ordinary caught-error rollback.
    let captured = '';
    const spy = vi.spyOn(fs,'rename').mockImplementation(async (from,to)=>{
      if (String(to) === journal) {
        const text = await fs.readFile(from,'utf8');
        if (JSON.parse(text).operations.at(-1).phase === phase) {
          captured = text;
          if (phase === 'prepared') throw new Error('at intent');
        }
      }
      await rename(from,to);
    });
    try {
      await writeWorkspaceText({...f,relativePath,toolCallId:'second',toolInput:{path:relativePath,oldText:'B',newText:'C'},content:'C'});
    } catch (e) { expect(phase).toBe('prepared'); expect(String(e)).toContain('at intent'); }
    finally { spy.mockRestore(); }
    expect(captured).toBeTruthy();
    await fs.writeFile(journal,captured);
    return { f, target, journal, invoke, calls };
  }
  it.each(['prepared','replacing','applied'] as const)('recovers only the last write at %s and keeps the original undo boundary',async phase=>{
    const { f, target, journal, invoke } = await interrupted(phase);
    const before = JSON.parse(await fs.readFile(journal,'utf8'));
    expect(before.operations[0].afterHash).toBe(before.operations[1].beforeHash);
    expect(await fs.readFile(target,'utf8')).toBe(phase==='prepared'?'B':'C');
    expect((await invoke()).repaired).toEqual(phase==='prepared'?['code.ts']:[]);
    const stat = await fs.stat(target,{bigint:true});
    expect((await invoke()).repaired).toEqual([]);
    expect((await fs.stat(target,{bigint:true})).ino).toEqual(stat.ino);
    await expect(writeWorkspaceText({...f,runId:'resumed',recoveryRuns:[f.runId],toolCallId:'third',
      toolInput:{newText:'C',oldText:'B',path:'code.ts'}, relativePath:'code.ts',content:'CC'})).rejects.toThrow(/重复/);
    expect(await fs.readFile(target,'utf8')).toBe('C');
    await undoChange(f,f.sessionId,'code.ts');
    expect(await fs.readFile(target,'utf8')).toBe('A');
    await expect(invoke()).rejects.toMatchObject({reason:'conflict'});
    expect(await fs.readFile(target,'utf8')).toBe('A');
  });
  it.each(['edited','rollback','lost','command','tamper'] as const)('does not alter files with %s evidence', async fault=>{
    const {target,journal,invoke,calls}=await interrupted(fault==='rollback'?'replacing':'prepared');
    if (fault==='edited' || fault==='rollback') await fs.writeFile(target,fault==='edited'?'user changes':'B');
    if (fault==='lost' || fault==='tamper') {
      const snapshot=JSON.parse(await fs.readFile(journal,'utf8'));
      if(fault==='lost') delete snapshot.operations; else snapshot.operations[1].beforeHash='0'.repeat(64);
      await fs.writeFile(journal,JSON.stringify(snapshot));
    }
    if(fault==='command') calls.push({...calls[1],id:'cmd',name:'powershell'});
    const original = await fs.readFile(journal,'utf8');
    await expect(invoke()).rejects.toThrow();
    expect(await fs.readFile(journal,'utf8')).toBe(original);
    expect(await fs.readFile(target,'utf8')).toBe(fault==='edited'?'user changes':'B');
  });
  it('reauthorizes a pending write and rechecks the target immediately before replacing it', async()=>{
    const { invoke, target, journal } = await interrupted('prepared');
    const before = await fs.readFile(journal,'utf8');
    await expect(invoke(async file=>{expect(file).toBe(target);throw new Error('access revoked');})).rejects.toThrow(/revoked/);
    expect(await fs.readFile(journal,'utf8')).toBe(before);
    await expect(invoke(async file=>{await fs.writeFile(file,'late edit');})).rejects.toMatchObject({reason:'conflict'});
    expect(await fs.readFile(target,'utf8')).toBe('late edit');
  });
  it('refuses the same path in a replacement project directory', async()=>{
    const {invoke,target,f}=await interrupted('applied');
    await fs.mkdir(path.join(f.root,'replacement'));
    const fresh = {...f, projectPath:path.join(f.root,'replacement')};
    await fs.writeFile(path.join(fresh.projectPath,'code.ts'),'C');
    await expect(recoverInterruptedWrites(fresh,f.sessionId,[f.runId],[],()=>{},async()=>{})).rejects.toThrow();
    expect(await fs.readFile(target,'utf8')).toBe('C');
    expect((await invoke()).repaired).toEqual([]);
  });
  it('snapshots the actual dirty bytes and restores BOM and CRLF across repeated edits', async () => {
    const f = await fixture(); const file = path.join(f.projectPath, 'dirty.ts');
    const original = Buffer.from('\ufeff// 用户尚未提交的修改\r\nexport const value = 1;\r\n');
    await fs.writeFile(file, original); await f.write('dirty.ts', '// first\n'); await f.write('dirty.ts', '// second\n');
    const changes = await getChanges(f, f.sessionId);
    expect(changes).toHaveLength(1); expect(changes[0]).toMatchObject({ before: original.toString(), after: '// second\n', conflict: false, created: false });
    await undoChange(f, f.sessionId, 'dirty.ts');
    expect(await fs.readFile(file)).toEqual(original); expect(await getChanges(f, f.sessionId)).toEqual([]);
  });

  it('protects edits and undo history when two sessions work from the same file snapshot', async () => {
    const first = await fixture();
    const second = { ...workspaceContext(first.projectPath, first.dataDir), sessionId: 'other-session', runId: 'other-run' };
    const relativePath = 'shared.ts';
    const file = path.join(first.projectPath, relativePath);
    const original = Buffer.from('\ufeff// 原始内容  \r\nconst value = 0;\r\n');
    await fs.writeFile(file, original);
    const [snapshot, stale] = await Promise.all([first, second].map(ctx => readWorkspaceText(ctx, relativePath)));
    const v1 = 'const value = 1;\n', v2 = 'const value = 2;\n';
    const writeSecond = (expectedText: string) => writeWorkspaceText({ ...second, relativePath, content: v2, expectedText });

    await first.write(relativePath, v1, snapshot);
    await expect(writeSecond(stale)).rejects.toThrow(/读取后已变化/);
    expect(await fs.readFile(file, 'utf8')).toBe(v1);
    expect(await getChanges(second, second.sessionId)).toEqual([]);

    await writeSecond(await readWorkspaceText(second, relativePath));
    await expect(first.write(relativePath, 'overwrite', v2)).rejects.toThrow(/新修改/);
    await expect(undoChange(first, first.sessionId, relativePath)).rejects.toThrow(/撤销冲突/);
    expect(await fs.readFile(file, 'utf8')).toBe(v2);
    expect(await getChanges(first, first.sessionId)).toMatchObject([{ before: original.toString(), after: v1, conflict: true }]);
    expect(await getChanges(second, second.sessionId)).toMatchObject([{ before: v1, after: v2, conflict: false }]);

    await undoChange(second, second.sessionId, relativePath);
    expect(await fs.readFile(file, 'utf8')).toBe(v1);
    await undoChange(first, first.sessionId, relativePath);
    expect(await fs.readFile(file)).toEqual(original);
  });

  it('preserves both the agent result and newer user edits when undo conflicts', async () => {
    const f = await fixture(); const file = path.join(f.projectPath, 'code.ts'); await fs.writeFile(file, 'original');
    await f.write('code.ts', 'agent'); await fs.writeFile(file, 'user after agent');
    await expect(undoChange(f, f.sessionId, 'code.ts')).rejects.toThrow(/撤销冲突/);
    await expect(f.write('code.ts', 'second agent')).rejects.toThrow(/新修改/);
    expect(await fs.readFile(file, 'utf8')).toBe('user after agent');
    expect((await getChanges(f, f.sessionId))[0]).toMatchObject({ before: 'original', after: 'agent', conflict: true });
  });

  it('checks an expected read value before mutation and safely undoes created nested files', async () => {
    const f = await fixture(); const file = path.join(f.projectPath, 'file.txt'); await fs.writeFile(file, 'newer user value');
    await expect(f.write('file.txt', 'BAD', 'stale read')).rejects.toThrow(/读取后已变化/);
    expect(await fs.readFile(file, 'utf8')).toBe('newer user value');
    await f.write('new/nested/code.ts', 'export const x = 1;');
    expect((await getChanges(f, f.sessionId))[0].created).toBe(true);
    await undoChange(f, f.sessionId, 'new/nested/code.ts');
    await expect(fs.stat(path.join(f.projectPath, 'new/nested/code.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails closed after a journaled write is interrupted and retains recoverable original content', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.projectPath, 'code.ts'), 'original'); await f.write('code.ts', 'agent');
    const journalFile = path.join(f.dataDir, 'changes', f.sessionId, 'index.json');
    const journal = JSON.parse(await fs.readFile(journalFile, 'utf8')); journal.records[0].pending = true;
    await fs.writeFile(journalFile, JSON.stringify(journal));
    expect((await getChanges(f, f.sessionId))[0]).toMatchObject({ conflict: true, before: 'original' });
    await undoChange(f, f.sessionId, 'code.ts');
    expect(await fs.readFile(path.join(f.projectPath, 'code.ts'), 'utf8')).toBe('original');
  });
});

describe('tool validation and context budget', () => {
  it.each([
    ['absent', /不匹配/],
    ['duplicate', /出现多次/],
  ] as const)('keeps original bytes and an empty journal when a later edit hunk is %s', async (oldText, reason) => {
    const f = await fixture();
    const file = path.join(f.projectPath, 'mixed.txt');
    const original = Buffer.from('\ufeff标题  \r\nfirst\r\nduplicate\n末尾\t\r\nduplicate');
    await fs.writeFile(file, original);
    const emit = vi.fn(), onFileModified = vi.fn();
    const edit = createWorkspaceTools({ ...f, maxResultChars: 500, emit, onFileModified, requestApproval: async () => true })
      .find(t => t.name === 'edit_file')!;
    const apply = (id: string, target: string) => edit.execute(id, {
      path: 'mixed.txt', edits: [{ oldText: 'first', newText: 'changed' }, { oldText: target, newText: 'last' }],
    }, undefined, undefined, {} as never);

    await expect(apply('invalid', oldText)).rejects.toThrow(reason);
    expect(await fs.readFile(file)).toEqual(original);
    expect(await getChanges(f, f.sessionId)).toEqual([]);
    expect(onFileModified).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'changes_updated' }));

    // A valid retry commits both hunks together without normalizing untouched bytes.
    await apply('retry', '末尾');
    expect(await fs.readFile(file)).toEqual(Buffer.from('\ufeff标题  \r\nchanged\r\nduplicate\nlast\t\r\nduplicate'));
    expect(onFileModified).toHaveBeenCalledTimes(1);
    await undoChange(f, f.sessionId, 'mixed.txt');
    expect(await fs.readFile(file)).toEqual(original);
  });

  it('rejects invalid parameters and ambiguous replacement without side effects', async () => {
    const f = await fixture(); const tools = createWorkspaceTools({ ...f, maxResultChars: 500, emit: () => {}, requestApproval: async () => true });
    const write = tools.find(t => t.name === 'write_file')!;
    await expect(write.execute('bad', { path: 'bad.txt', content: 5 }, undefined, undefined, {} as never)).rejects.toThrow(/参数无效/);
    await expect(write.execute('bad', { path: 'bad.txt', content: 'x', extra: true }, undefined, undefined, {} as never)).rejects.toThrow(/参数无效/);
    await fs.writeFile(path.join(f.projectPath, 'same.txt'), 'same same');
    await expect(tools.find(t => t.name === 'edit_file')!.execute('edit', { path: 'same.txt', oldText: 'same', newText: 'changed' }, undefined, undefined, {} as never)).rejects.toThrow(/出现多次/);
    expect(await fs.readFile(path.join(f.projectPath, 'same.txt'), 'utf8')).toBe('same same');
    await fs.writeFile(path.join(f.projectPath, 'overlap.txt'), 'aaa');
    await expect(tools.find(t => t.name === 'edit_file')!.execute('overlap', { path: 'overlap.txt', oldText: 'aa', newText: 'changed' }, undefined, undefined, {} as never)).rejects.toThrow(/出现多次/);
    expect(await fs.readFile(path.join(f.projectPath, 'overlap.txt'), 'utf8')).toBe('aaa');
    await expect(fs.stat(path.join(f.projectPath, 'bad.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('budgets model output while retaining the full page for the UI and emits changes', async () => {
    const f = await fixture(); const events: unknown[] = []; let starts = 0;
    const tools = createWorkspaceTools({ ...f, maxResultChars: 400, emit: e => events.push(e), requestApproval: async () => true, beforeTool: () => { starts++; } });
    const content = Array.from({ length: 250 }, (_, i) => `line ${i + 1}: 中文内容${'x'.repeat(50)}`).join('\n');
    await fs.writeFile(path.join(f.projectPath, 'long.ts'), content);
    const response = await tools.find(t => t.name === 'read_file')!.execute('read', { path: 'long.ts', maxLines: 200 }, undefined, undefined, {} as never);
    expect((response.content[0] as { text: string }).text.length).toBeLessThanOrEqual(400);
    expect((response.content[0] as { text: string }).text).toContain('截断');
    expect((response.details as { fullOutput: string }).fullOutput).toContain('下一页从 201 行');
    await tools.find(t => t.name === 'write_file')!.execute('write', { path: 'created.ts', content: '中文' }, undefined, undefined, {} as never);
    expect(starts).toBe(2); expect(events).toEqual([{ type: 'changes_updated', runId: f.runId, sessionId: f.sessionId }]);
  });
});

describe('authorized external resources and read-only attachments', () => {
  it('binds external journal resources to the registered project and session before exposing content', async () => {
    const f = await fixture(); const target = path.join(f.outside, 'external.txt');
    const tools = createWorkspaceTools({ ...f, approvalMode: 'full', maxResultChars: 1000, emit: () => {}, requestApproval: async () => true });
    await tools.find(t => t.name === 'write_file')!.execute('write', { path: target, content: 'external' }, undefined, undefined, {} as never);
    const journalFile = path.join(f.dataDir, 'changes', f.sessionId, 'index.json');
    const original = await fs.readFile(journalFile, 'utf8');
    const forged = JSON.parse(original); forged.records[0].path = 'other.txt';
    await fs.writeFile(journalFile, JSON.stringify(forged));
    await expect(getChanges(f, f.sessionId)).rejects.toThrow('不一致');
    await fs.writeFile(journalFile, original);
    const other = path.join(f.dataDir, 'changes/other-session'); await fs.mkdir(other, { recursive: true });
    await fs.copyFile(journalFile, path.join(other, 'index.json'));
    await fs.copyFile(path.join(f.dataDir, 'changes', f.sessionId, 'resource.key'), path.join(other, 'resource.key'));
    await expect(getChanges(f, 'other-session')).rejects.toThrow('不一致');
    await fs.writeFile(target, 'manual');
    const review = await previewChangeCheckpoint(f, f.sessionId, target);
    await checkpointChange(f, f.sessionId, target, review.currentHash, review.recordHash);
    expect(await fs.readFile(target, 'utf8')).toBe('manual');
    expect((await getChanges(f, f.sessionId))[0].conflict).toBe(false);
  });

  it('asks for external writes and independently journals same-named external and project files', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.outside, 'same.txt'), 'outside original'); await fs.writeFile(path.join(f.projectPath, 'same.txt'), 'project original');
    await fs.mkdir(f.dataDir, { recursive: true });
    await beginRunChanges(f, f.sessionId, f.runId);
    const approvals: any[] = []; const tools = createWorkspaceTools({ ...f, approvalMode: 'auto', maxResultChars: 1000, emit: () => {}, requestApproval: async a => { approvals.push(a); return true; } });
    const write = tools.find(t => t.name === 'write_file')!;
    await write.execute('external', { path: path.join(f.outside, 'same.txt'), content: 'outside agent' }, undefined, undefined, {} as never);
    await write.execute('project', { path: 'same.txt', content: 'project agent' }, undefined, undefined, {} as never);
    expect(approvals).toHaveLength(1); expect(approvals[0]).toMatchObject({ kind: 'write', resource: path.join(f.outside, 'same.txt'), toolCallId: 'external' });
    const changes = await getChanges(f, f.sessionId); expect(changes).toHaveLength(2);
    expect(changes.find(c => path.isAbsolute(c.path))).toMatchObject({ before: 'outside original', after: 'outside agent', conflict: false });
    const summary = await finishRunChanges(f, f.sessionId, f.runId);
    const external = summary.changes.find(c => path.isAbsolute(c.path)); expect(external).toMatchObject({ kind: 'modified' }); expect(external?.conflict).toBeFalsy();
    await undoChange(f, f.sessionId, path.join(f.outside, 'same.txt'));
    expect(await fs.readFile(path.join(f.outside, 'same.txt'), 'utf8')).toBe('outside original');
    expect(await fs.readFile(path.join(f.projectPath, 'same.txt'), 'utf8')).toBe('project agent');
    await expect(undoChange(f, f.sessionId, path.join(f.outside, 'unknown.txt'))).rejects.toThrow('没有找到');
  });
  it('denies an external write before changing files and full access avoids prompts', async () => {
    const f = await fixture(); const target = path.join(f.outside, 'new.txt'); let calls = 0;
    const denied = createWorkspaceTools({ ...f, maxResultChars: 500, emit: () => {}, requestApproval: async () => { calls++; return false; } }).find(t => t.name === 'write_file')!;
    await expect(denied.execute('denied', { path: target, content: 'bad' }, undefined, undefined, {} as never)).rejects.toThrow('拒绝'); expect(calls).toBe(1);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const allowed = createWorkspaceTools({ ...f, approvalMode: 'full', maxResultChars: 500, emit: () => {}, requestApproval: async () => { throw new Error('must not ask'); } }).find(t => t.name === 'write_file')!;
    await allowed.execute('allowed', { path: target, content: 'ok' }, undefined, undefined, {} as never); expect(await fs.readFile(target, 'utf8')).toBe('ok');
  });
  it('reads projectless attachments but exposes no mutation tools and rejects attachment escapes', async () => {
    const f = await fixture(); await fs.writeFile(path.join(f.outside, 'reference.txt'), 'reference material');
    const attachments = [{ id: 'folder', name: 'reference', kind: 'folder' as const, size: 0, storagePath: f.outside }];
    const ctx = { ...f, projectPath: '', attachments, maxResultChars: 1000, emit: () => {}, requestApproval: async () => { throw new Error('attachment must not ask'); } };
    const tools = createWorkspaceTools(ctx); expect(tools.some(t => ['write_file', 'edit_file', 'powershell'].includes(t.name))).toBe(false);
    const read = tools.find(t => t.name === 'read_file')!;
    const output = await read.execute('read', { path: 'attachment:folder/reference.txt' }, undefined, undefined, {} as never); expect(JSON.stringify(output)).toContain('reference material');
    await expect(read.execute('escape', { path: 'attachment:folder/../project/a.txt' }, undefined, undefined, {} as never)).rejects.toThrow('路径穿越');
    await expect(read.execute('absolute', { path: path.join(f.outside, 'reference.txt') }, undefined, undefined, {} as never)).rejects.toThrow('未指定工作区');
    const full = createWorkspaceTools({ ...ctx, projectPath: f.projectPath, approvalMode: 'full' });
    for (const pathname of ['attachment:folder/reference.txt', path.join(f.outside, 'reference.txt')]) await expect(full.find(t => t.name === 'write_file')!.execute('write', { path: pathname, content: 'bad' }, undefined, undefined, {} as never)).rejects.toThrow('只读');
  });
  it('keeps private app data inaccessible even in full access and omits writes in plan mode', async () => {
    const f = await fixture(); const dataDir = path.join(f.projectPath, 'private-data'); await fs.mkdir(dataDir); await fs.writeFile(path.join(dataDir, 'key.txt'), 'private-secret');
    const ctx = { ...f, ...workspaceContext(f.projectPath, dataDir), approvalMode: 'full' as const, maxResultChars: 1000, emit: () => {}, requestApproval: async () => true };
    const tools = createWorkspaceTools(ctx); const read = tools.find(t => t.name === 'read_file')!;
    await expect(read.execute('private', { path: 'private-data/key.txt' }, undefined, undefined, {} as never)).rejects.toThrow(/私有数据|受保护/);
    const search = await tools.find(t => t.name === 'search')!.execute('search', { query: 'private-secret' }, undefined, undefined, {} as never); expect(JSON.stringify(search)).not.toContain('private-secret');
    const plan = createWorkspaceTools({ ...ctx, workMode: 'plan' }); expect(plan.some(t => ['write_file', 'edit_file', 'powershell'].includes(t.name))).toBe(false); expect(plan.some(t => t.name === 'ask_question')).toBe(true); expect(plan.some(t => t.name === 'propose_plan')).toBe(true);
  });
});
