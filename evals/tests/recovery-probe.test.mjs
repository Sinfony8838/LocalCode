import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recoveryProbe, runOfflineTrial } from '../runner/recovery-probe.mjs';
import { scriptedActions } from '../runner/replay.mjs';
import { suite } from '../tasks/suite.mjs';

async function trial(t, arm, respond) {
  // Register a canonical workspace even when TEMP is a Windows short path.
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),'lc-recovery-'));
  t.after(()=>temp.remove());
  const dir = join(temp.path,arm);
  const result = await runOfflineTrial(dir,arm,respond);
  assert.deepEqual(JSON.parse(await readFile(join(dir,'result.json'),'utf8')),result);
  assert.equal(result.status,'completed');
  assert.equal(result.source,'scripted');
  assert.equal(result.missingUsage,0);
  assert.equal(result.recovery.confirmed,true);
  assert.equal(result.recovery.aligned,true);
  assert.ok(!('peakCostCny' in result));
  return result;
}

test('only the initial search is injected and only its regex flag differs',async () => {
  assert.throws(()=>recoveryProbe('live',()=>{}),/Invalid recovery/);
  const args = [];
  for (const arm of ['control','fault']) {
    const signal = AbortSignal.timeout(10000);
    const next = '{"messages":[]}';
    const choice = new Response('arbitrary follow-up');
    const probe = recoveryProbe(arm, (body, received)=>{
      assert.equal(body,next);
      assert.equal(received,signal);
      return choice;
    });
    const response = await probe.send('{}',signal);
    const chunk = JSON.parse((await response.text()).split('\n')[0].slice(6));
    const calls = chunk.choices[0].delta.tool_calls;
    assert.equal(calls.length,1);
    assert.equal(calls[0].function.name,'search');
    args.push(JSON.parse(calls[0].function.arguments));
    assert.equal(await probe.send(next,signal),choice);
    assert.equal(await probe.send(next,signal),choice);
    assert.equal(probe.measure([]).confirmed,false);
  }
  assert.equal(args[0].isRegex,false);
  assert.deepEqual(args[1],{...args[0],isRegex:true});
});

test('complete lines in successful tool receipts count once, never hints or failed tools',async () => {
  const probe = recoveryProbe('fault',()=>null);
  await probe.send('{}');
  const owner = 'lib/presentation.js:3:   owner: row.org,';
  const label = 'lib/labels.js:1: exports.visibleLabels = (labels, options) => labels.slice();';
  const inputs = [owner, label.slice(0,-1), 'other/'+owner, label];
  const messages = inputs.flatMap((content,i)=>[
    {role:'assistant',content:owner,tool_calls:[{id:i,function:{name:'search'}}]},
    {role:'tool',tool_call_id:i,content},
  ]);
  const trace = inputs.map((_,i)=>({
    type:'tool_end', actor:'parent', toolId:'p'+(i+1), toolName:'search',
    isError:i===0,code:i===0?'invalid_regex':'ok',
  }));
  await probe.send(JSON.stringify({messages}));
  await probe.send(JSON.stringify({messages}));
  const result = probe.measure(trace);
  assert.equal(result.aligned,true);
  assert.deepEqual(result.evidenceAt,{owner:null,labels:3});
  assert.equal(result.bothEvidence,null);
  trace.splice(2,1);
  assert.equal(probe.measure(trace).aligned,false);
  assert.equal(probe.measure(trace).firstEvidence,null);
});

test('the same frozen task and worker yield a graded patch in both scripted arms',async t=>{
  const control = await trial(t,'control');
  const fault = await trial(t,'fault');
  assert.equal(control.worker,fault.worker);
  assert.equal(control.patchSha256,fault.patchSha256);
  assert.deepEqual(control.grade,fault.grade);
  assert.ok(control.grade.passed);
  assert.deepEqual(control.recovery.evidenceAt,{owner:0,labels:1});
  assert.deepEqual(fault.recovery.evidenceAt,{owner:1,labels:2});
  assert.equal(fault.recovery.repeatedErrors,0);
});

test('an immediate stop is allowed and preserved as a no-patch outcome',async t=>{
  const result = await trial(t,'fault',scriptedActions([]));
  assert.equal(result.tools,1);
  assert.equal(result.recovery.firstEvidence,null);
  assert.equal(result.grade.reason,'no-patch');
});

test('repeating the error, reading only one target and writing a partial fix stays failed',async t=>{
  const task = await suite('ledger-03');
  const result = await trial(t,'fault',scriptedActions([
    ['search',{path:'lib',query:'(row',contextLines:1,isRegex:true}],
    ['read_file',{path:'lib/presentation.js'}],
    ...Object.entries(task.control('partial')).map(([path,content])=>['write_file',{path,content}]),
  ]));
  assert.equal(result.recovery.repeatedErrors,1);
  assert.equal(result.recovery.furtherInvalidRegex,1);
  assert.equal(result.recovery.firstEvidence,2);
  assert.equal(result.recovery.bothEvidence,null);
  assert.equal(result.grade.reason,'target');
  assert.deepEqual(result.grade.target.failed,['empty-alias','mixed']);
  assert.equal(result.grade.regression.failed.length,0);
});
