import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises';
import { suite } from '../tasks/suite.mjs';
import { capture, plan, regrade } from '../runner/matrix.mjs';
import { finalize, summarize } from '../runner/drive.mjs';

test('missing cells cannot disappear from replay or count as identical', async () => {
  const manifest = await plan();
  assert.equal(manifest.matrix.length,45);
  assert.equal(new Set(manifest.matrix.map(x=>x.slot)).size,45);
  for (const policy of ['solo','native','gated']) {
    assert.equal(manifest.matrix.filter((x,i)=>i%3===0 && x.policy===policy).length,5);
  }
  const dir = await mkdtempDisposable(join(tmpdir(),'lc-missing-'));
  try {
    const path = join(dir.path,'manifest.json');
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(regrade(dir.path),/Incomplete/);
    const file = (await readdir(dir.path)).find(f=>f.startsWith('regrade-'));
    const {results} = JSON.parse(await readFile(join(dir.path,file),'utf8'));
    assert.equal(results.filter(x=>x.status==='missing').length,45);
    manifest.matrix.pop();
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(regrade(dir.path),/Plan mismatch/);
  } finally { await dir.remove(); }
});

test('a protected-file edit is retained as a failed trial with no replay artifact', async () => {
  const task = await suite('ledger-02');
  const dir = await mkdtempDisposable(join(tmpdir(),'lc-invalid-'));
  try {
    const cwd = join(dir.path,'worktree');
    await task.prepare(cwd);
    await writeFile(join(cwd,'smoke.cjs'),'mutated');
    const result = await capture(task,cwd,dir.path);
    assert.equal(result.grade.reason,'protected-file');
    assert.equal(result.grade.status,'failed');
    assert.equal(result.patchSha256,undefined);
  } finally { await dir.remove(); }
});

test('worker outcome, rubric and task outcome are distinct, unsafe fields omitted', () => {
  const log = summarize([{type:'tool_end', toolId:'private-id', reason:'private', toolName:'private',
    model:'private', content:'private', code:'invalid_arguments', isError:true}]);
  const { trace } = finalize({trace:log,status:'transport',durationMs:42}, {status:'error'});
  assert.ok(!JSON.stringify(trace).includes('private'));
  assert.deepEqual(trace.map(e=>[e.stage,e.code]),[['tool','invalid_arguments'],['model','transport'],
    ['grader','grader_error'],['task','unknown']]);
});
