import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempDisposable, readdir, writeFile } from 'node:fs/promises';
import { suite, catalog } from '../tasks/suite.mjs';
import { run } from '../isolate/index.mjs';

test('split by code family and exclude pilot ids', () => {
  assert.equal(new Set(catalog.map(t => t.id)).size,12);
  assert.equal(catalog.some(t => t.id.startsWith('cmd-')),false);
  for (const {id, split} of catalog) {
    assert.ok(catalog.filter(t=>t.id.split('-')[0]===id.split('-')[0]).every(t=>t.split===split));
  }
});

for (const {id} of catalog) {
  test(id + ' | reject both negatives, accept both positives', async t => {
    const task = await suite(id);
    const temp = await mkdtempDisposable(join(tmpdir(),'lc-control-'));
    try {
      const prompt = await task.prepare(temp.path);
      assert.doesNotMatch(prompt,/代理|委派|explore_codebase/);
      assert.deepEqual((await readdir(temp.path)).sort(), id.startsWith('cli-') ?
        ['LICENSE','index.js','lib','smoke.cjs'] : ['index.js','lib','smoke.cjs']);
      assert.deepEqual(await task.collect(temp.path),{});
      const results = [];
      for (const kind of ['initial','partial','reference','alternate']) {
        const patch = task.control(kind);
        const grade = await task.grade(patch);
        results.push([kind,grade.target?.passed,grade.target?.total,grade.regression?.total]);
        assert.equal(grade.status, ['initial','partial'].includes(kind) ? 'failed' : 'passed', JSON.stringify(grade));
        assert.deepEqual(grade.regression.failed, []);
        assert.equal(grade.target.failed.includes('public'), kind === 'initial');
        assert.equal(grade.reason,kind==='initial'?'no-patch':kind==='partial'?'target':null);
        if (kind === 'partial') {
          for (const [file,source] of Object.entries(patch)) await writeFile(join(temp.path,file),source);
          assert.deepEqual(await task.collect(temp.path),patch);
          const smoke = await run({cwd:temp.path,files:task.modules,args:['smoke.cjs']});
          assert.equal(smoke.code,0,smoke.stderr);
        }
      }
      assert.notDeepEqual(task.control('alternate'),task.control('reference'));
      t.diagnostic(JSON.stringify(results));
    } finally { await temp.remove(); }
  });
}

test('a grader exception never becomes a task failure or a pass', async () => {
  const task = await suite('cli-01');
  assert.equal((await task.grade({},async()=>{throw Error('private');})).status,'error');
  assert.equal((await task.grade({'lib/../index.js':'x'})).reason,'protected-file');
});
