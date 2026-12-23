import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposable, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reviewTransport } from '../runner/resume.mjs';
import { Budget, MODEL, UNIT, MAX_OUTPUT } from '../runner/budget.mjs';

const matrix = [['cmd-01','solo'],['cmd-02','native'],['cmd-01','gated']];
const manifest = { matrix, model: MODEL, taskVersion: 'task', verifier: 'grade' };
const patch = '{}';
async function fixture(t) {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'lc-transport-review-'));
  t.after(() => temp.remove());
  const slot = i => path.join(temp.path, matrix[i].join('-'));
  const review = (commit = 'runner') => reviewTransport(temp.path, manifest, commit);
  async function make(i, status = 'transport') {
    const dir = slot(i);
    await mkdir(dir);
    const [task,policy] = matrix[i];
    const ledger = new Budget(path.join(dir, 'requests.json'));
    const id = ledger.reserve(2000,MAX_OUTPUT);
    ledger.settle(id,{prompt_tokens:600,completion_tokens:10});
    const peakCostCny = ledger.committed/UNIT;
    ledger.reserve(2000,MAX_OUTPUT);
    const result = {
      task,policy,model:MODEL,source:'deepseek',status,trace:[{type:'run_start'}],
      requests:2, missingUsage:1, reservedCny:ledger.committed/UNIT, peakCostCny,
      grade:{status:'failed',version:'grade',taskVersion:'task'},
      patchSha256:createHash('sha256').update(patch).digest('hex')
    };
    await writeFile(path.join(dir,'patch.json'),patch);
    await writeFile(path.join(dir,'result.json'),JSON.stringify(result));
    return result;
  }
  return {slot,review,make};
}
test('transport review binds every completed slot, the charge holds and the runner revision', async t => {
  const {make,review,slot} = await fixture(t);
  await assert.rejects(review(), /No interrupted/);
  await make(0);
  const initial = await review();
  assert.equal(initial.digest,(await review()).digest);
  assert.notEqual(initial.digest,(await review('changed')).digest);
  const second = await make(1,'completed');
  const updated = await review();
  assert.notEqual(updated.digest,initial.digest);
  assert.deepEqual(updated.record.prefix.map(p=>p.slot), ['cmd-01-solo','cmd-02-native']);
  await writeFile(path.join(slot(1),'result.json'), JSON.stringify({...second,reservedCny:0}));
  await assert.rejects(review(), /Budget mismatch/);
});
test('no continuation across gaps, partial evidence, changed patches or a finished batch', async t => {
  const {make,review,slot} = await fixture(t);
  await make(1);
  await assert.rejects(review(), /non-contiguous/);
  await make(0);
  await make(2);
  await assert.rejects(review(), /No interrupted/);
  await writeFile(path.join(slot(0),'patch.json'),'changed');
  await assert.rejects(review(), /Review rejected/);
});
test('a directory without result evidence is never treated as an unstarted slot', async t => {
  const {make,review,slot} = await fixture(t);
  await make(0);
  await mkdir(slot(1));
  await assert.rejects(review(), {code:'ENOENT'});
});
test('a provider error cannot be cleared by a transport review', async t => {
  const {make,review} = await fixture(t);
  await make(0,'provider_401');
  await assert.rejects(review(), /Review rejected/);
});
