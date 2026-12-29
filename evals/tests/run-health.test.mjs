import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposable, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { diagnose, inspectLog } from '../runner/run-health.mjs';

const start = {type:'run_start',delegationPolicy:'gated',agentMode:'ultra',evaluation:true};
const settle = {type:'run_settled',status:'completed',toolCalls:0,parentToolCalls:0,childToolCalls:0};
const child = {source:'system',delegationId:'d1'};
const begin = {type:'delegation_start',...child};
const end = {type:'delegation_end',...child,status:'cancelled',reason:'cancelled'};
const reject = {type:'tool_rejected',actor:'child',delegationId:'d1',code:'budget_exhausted'};
const usage = {type:'model_usage',actor:'child',delegationId:'d1',stopReason:'error',
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const received = {...usage,stopReason:'toolUse',usage:{...usage.usage,input:35,output:15}};
const missing = {type:'usage_missing'};
const failed = {...settle,status:'failed'};
const log = (...events) => events.map((e,i)=>JSON.stringify({schema:2,elapsedMs:i,...e})).join('\r\n')+'\r\n';
const check = (...events) => diagnose(log(start,...events));

test('interleaved children separate actual starts, denied proposals, verified citations and fallback',()=>{
  const sibling = {source:'model',delegationId:'d2'};
  const r = check({type:'delegation_proposal',...child},begin,
    {type:'delegation_request',...sibling},{...begin,...sibling},
    {type:'delegation_proposal',source:'system',delegationId:'d3'},
    {type:'delegation_decision',source:'system',delegationId:'d3',allowed:false,reason:'tool_budget'},
    reject,{...end,status:'fallback',reason:'tool_budget'},
    {...end,...sibling,status:'completed',reason:'verified',citationCount:3,verifiedCount:3},settle);
  assert.equal(r.status,'completed');
  assert.deepEqual(r.children,{modelRequests:1,systemProposals:2,denied:1,started:2,model:1,system:1,
    verified:1,unchecked:0,fallback:1,toolBudget:1,timeout:0,cancelled:0,failed:0});
  assert.equal(r.tools.childRejected,1);
  assert.deepEqual(r.findings,['tool_budget','completed']);
});

test('local abort suspicion requires adjacent zero-use terminal events for the same child',()=>{
  const old = check(begin,received,reject,usage,missing,end,failed);
  assert.deepEqual(old.findings,['suspect_local_abort','failed']);
  assert.equal(old.alerts.usageMissing,1);
  assert.equal(old.children.cancelled,1);
  for (const variant of [{stopReason:'toolUse'},{delegationId:'d2'},{actor:'parent'},
    {usage:{...usage.usage,cacheRead:1}},{usage:{}}]) {
    const r = check(begin,received,reject,{...usage,...variant},missing,end,failed);
    assert.deepEqual(r.findings,['usage_alert','failed']);
  }
  assert.deepEqual(check(begin,{...usage,stopReason:'toolUse'},missing,reject,end,failed).findings,
    ['usage_alert','failed']);
  assert.deepEqual(check(begin,received,reject,usage,missing,missing,end,failed).findings,['usage_alert','failed']);
});

test('cancellation races, new requests, missing earlier usage and incomplete traces do not explain away an alert',()=>{
  const chain = [reject,usage,missing];
  for (const log of [
    [begin,...chain,end,failed],
    [begin,received,...chain,end,{...settle,status:'interrupted'}],
    [begin,received,...chain],
    [begin,received,...chain,{...end,status:'fallback',reason:'timeout'},failed],
    [begin,received,{type:'explore_request_start',delegationId:'d1'},...chain,end,failed],
  ]) {
    const r = check(...log);
    assert.equal(r.alerts.suspectLocalAbort,0);
    assert.ok(r.findings.includes('usage_alert'));
    assert.equal(r.children.toolBudget,0);
  }
});

test('no delegation, child timeout, interrupted, parent budget and incomplete logs stay distinct',()=>{
  assert.equal(check(settle).children.started,0);
  assert.deepEqual(check(begin,{...end,status:'fallback',reason:'timeout'},settle).findings,['timeout','completed']);
  assert.deepEqual(check(begin,end,{...settle,status:'interrupted'}).findings,['interrupted']);
  assert.deepEqual(check({type:'tool_limit',actor:'parent'},failed).findings,['parent_budget','failed']);
  assert.equal(check(begin).status,'incomplete');
  assert.equal(check(begin).elapsedMs,null);
});

test('legacy native task reports parent-only tool totals and unchecked evidence',()=>{
  const r = diagnose(log({...start,delegationPolicy:'native',agentMode:undefined,evaluation:false},
    {type:'tool_start',actor:'parent',toolId:'p1'},begin,
    {type:'tool_start',actor:'child',toolId:'d1.t1',...child},
    {type:'tool_end',actor:'child',toolId:'d1.t1',isError:true,...child},
    {...end,status:'completed',reason:'unchecked'},
    {type:'tool_end',actor:'parent',toolId:'p1',isError:false},
    {...settle,toolCalls:1,parentToolCalls:1,childToolCalls:1}));
  assert.equal(r.mode,'legacy');
  assert.equal(r.children.unchecked,1);
  assert.equal(r.children.verified,0);
  assert.deepEqual(r.tools,{parent:1,child:1,errors:1,childRejected:0});
});

test('rejects corrupt or merged logs, contradictory counters and invented verification',()=>{
  for (const text of ['', '{}', log(start)+'{', log(start,settle,start,settle), log(settle),
    log({...start,schema:1},settle),log(start,begin,settle),log(start,begin,begin,end,settle),
    log(start,begin,{...end,status:'completed',reason:'verified',citationCount:2,verifiedCount:1},settle),
    log(start,{...settle,parentToolCalls:1}),log(start,{...settle,status:'private'}),log({...start,agentMode:'oops'},settle),
    log(start,begin,{type:'tool_start',actor:'child',delegationId:'d1',toolId:'d2.t1'}),
    log(start,{type:'secret'},settle), log(start,{...settle,extra:'x'.repeat(17000)})]) {
    assert.deepEqual(diagnose(text).findings,['invalid_log']);
  }
});

test('rejects delegation evidence that cannot belong to the recorded run',()=>{
  const verified = {...end,status:'completed',reason:'verified',citationCount:1,verifiedCount:1};
  const native = {...start,delegationPolicy:'native',agentMode:undefined,evaluation:false};
  const solo = {...start,delegationPolicy:'solo',agentMode:undefined};
  for (const text of [
    log(native,begin,verified,settle),
    log(solo,reject,settle),
    log(start,begin,verified,reject,settle),
    log(start,begin,{...reject,delegationId:'d2'},verified,settle),
  ]) assert.deepEqual(diagnose(text).findings,['invalid_log']);
  assert.deepEqual(check(begin,reject,{...end,status:'fallback',reason:'tool_budget'},settle).findings,
    ['tool_budget','completed']);
});

test('one bounded local JSONL only, no private input in human, JSON or error output',async t=>{
  const secret = 'private-canary';
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),secret));
  t.after(()=>temp.remove());
  const file = join(temp.path,secret+'.jsonl');
  const script = fileURLToPath(new URL('../runner/run-health.mjs',import.meta.url));
  function cli(code,...args) {
    const {status,stdout,stderr} = spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    assert.equal(status,code);
    assert.doesNotMatch(stdout+stderr,/private-canary|d321|sk_example/);
    return stdout;
  }
  await writeFile(file,log({...start,prompt:secret,model:'sk_example'}, {...begin,delegationId:'d321'},
    {...end,delegationId:'d321',status:'fallback',reason:'timeout'}, {...settle,content:secret}));
  assert.match(cli(0,file),/子任务超时/);
  assert.equal(JSON.parse(cli(0,'--json',file)).children.timeout,1);
  await writeFile(file,log(start,missing,failed));
  assert.equal(JSON.parse(cli(1,'--json',file)).status,'failed');
  await writeFile(file,secret);
  assert.deepEqual(JSON.parse(cli(2,'--json',file)).findings,['invalid_log']);
  cli(2,file,file);
  cli(2,file+'.jsonl');
  await writeFile(file,new Uint8Array([0xff,0xfe]));
  assert.deepEqual((await inspectLog(file)).findings,['invalid_log']);
  await writeFile(file,Buffer.alloc(8*1024*1024+1));
  for (const path of [file,temp.path,'//invalid/a.jsonl','file:///x.jsonl','a:stream.jsonl']) {
    assert.deepEqual((await inspectLog(path)).findings,['invalid_file']);
  }
});
