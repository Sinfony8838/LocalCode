import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchDemo, dispatchMock, dispatchMetrics, problems } from '../runner/dispatch-demo.mjs';
import { hash, suite } from '../tasks/suite.mjs';

test('child fixture rejects unexpected capabilities and unobserved citations',async ()=>{
  const { send, observed } = dispatchMock({});
  const request = (names,content) => JSON.stringify({
    tools:names.map(name=>({function:{name}})),
    messages:[{role:'system',content:'只读代码探索子代理\n探索目标：负责人 owner'},
      {role:'tool',content}],
  });
  await assert.rejects(send(request(['read_file','write_file'],'ignored')),/capabilities/);
  await assert.rejects(send(request(['read_file'],'lib/presentation.js（共 8 行）\n3:   owner: different,')),/unobserved/);
  assert.equal(observed.cited.length,0);
});

test('counts model requests separately from starts and requires paired verified completion',()=>{
  const trace = [
    {type:'delegation_request',source:'model'},
    {type:'delegation_request',source:'system'},
    {type:'delegation_start',source:'system',delegationId:'d1'},
    {type:'delegation_end',status:'completed',reason:'verified',citationCount:1,verifiedCount:1,delegationId:'d2'},
  ];
  const metrics = dispatchMetrics(trace);
  assert.equal(metrics.modelRequests,1);
  assert.equal(metrics.systemStarts,1);
  assert.equal(metrics.paired,false);
  trace[3].delegationId = 'd1';
  assert.equal(dispatchMetrics(trace).paired,true);
  trace[3].reason = 'invalid_citation';
  assert.equal(dispatchMetrics(trace).paired,false);
});

test('five dispatch controls preserve parent actions, verified evidence and the independently graded patch',async t=>{
  // Windows runners can expose TEMP through an alias. Register the canonical
  // root just like the desktop does, before the worker checks for substitution.
  const dir = await mkdtempDisposable(join(await realpath(tmpdir()),'lc-dispatch-'));
  t.after(()=>dir.remove());
  const rows = await dispatchDemo(dir.path);
  assert.deepEqual(rows.map(r=>r.slot),['off','legacy-c','auto-serial','auto','ultra']);
  assert.deepEqual(rows.map(r=>[r.slot,...r.failures]),rows.map(r=>[r.slot]));
  assert.deepEqual(rows.map(r=>r.modelRequests),[0,0,0,0,0]);
  assert.deepEqual(rows.map(r=>r.systemStarts),[0,0,2,2,2]);
  assert.deepEqual(rows.map(r=>r.verified),[0,0,2,2,2]);
  assert.equal(new Set(rows.map(r=>r.patchSha256)).size,1);
  const task = await suite('ledger-03');
  const runIds = new Set();
  for (const {slot} of rows) {
    const read = name=>readFile(join(dir.path,slot,name),'utf8');
    const result = JSON.parse(await read('result.json'));
    runIds.add(result.runId);
    assert.equal(result.source,'scripted');
    assert.equal(result.grade.passed,true);
    const patch = await read('patch.json');
    assert.equal(hash(patch),result.patchSha256);
    assert.deepEqual(await task.grade(JSON.parse(patch)),result.grade);
    assert.deepEqual(result.trace.filter(e=>e.type==='tool_start' && e.actor==='parent').map(e=>e.toolName),
      ['read_file','write_file','write_file']);
    if (slot==='auto') {
      assert.ok(problems({...result,missingUsage:1}).includes('usage'));
      const scheduling = {...result.scheduling,overlapMs:0};
      assert.ok(problems({...result,scheduling}).includes('concurrency'));
      const observed = {...result.observed,delivered:['owner']};
      assert.ok(problems({...result,observed}).includes('evidence'));
      const trace = result.trace.filter(e=>e.type!=='delegation_start');
      assert.ok(problems({...result,trace}).includes('dispatch'));
    }
  }
  assert.equal(runIds.size,5);
});
