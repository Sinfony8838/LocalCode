import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, mkdir, writeFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { quotaCases, quotaProblems } from '../runner/child-quota-probe.mjs';
import { quotaReport } from '../runner/quota-report.mjs';
import { suite, VERIFIER, VERSION } from '../tasks/suite.mjs';

const marker = 'private_canary</style><script>alert(1)</script>';
const worker = 'a'.repeat(64);
const task = await suite('queue-01');

// Hand-constructed engine events. No worker, provider, grade execution or user files.
function fixture({mode,count,omit}) {
  const width = mode==='auto' ? 1 : 2;
  const readings = omit && width===1 ? 0 : 6;
  const fallback = count-6;
  const verified = omit ? 0 : width-fallback;
  const trace = [];
  const add = (type,data) => trace.push({schema:2,type,elapsedMs:trace.length,args:marker,...data});
  const parent = {actor:'parent',toolName:'read_file',toolId:'p1'};
  const child = i => ({source:'system',delegationId:'d'+(i+1)});
  const parentRequests = omit ? 1 : 4;
  const childRequests = omit ? (width===1 ? 1 : 4) : 2*width-fallback;
  const requests = parentRequests+childRequests;
  add('run_start',{agentMode:mode,evaluation:true,delegationPolicy:'gated'});
  for (let i=0;i<requests-Number(omit);i++) add('model_usage',{input:120,output:12});
  add('tool_start',parent);
  for (let i=0;i<width;i++) add('delegation_start',child(i));
  for (let i=0;i<readings;i++) {
    const c = child(i%width);
    const fields = {...c,actor:'child',toolId:c.delegationId+'.t'+i,toolName:'read_file'};
    add('tool_start',fields);
    add('tool_end',{...fields,isError:false});
  }
  if (fallback) add('tool_rejected',{...child(0),actor:'child',code:'budget_exhausted'});
  if (omit) add('usage_missing');
  for (let i=0;i<width;i++) add('delegation_end',{...child(i),...(omit ?
    {status:'cancelled',reason:'cancelled'} : fallback && i===0 ?
    {status:'fallback',reason:'tool_budget'} :
    {status:'completed',reason:'verified',verifiedCount:1,citationCount:1})});
  add('tool_end',{...parent,isError:omit});
  if (!omit) for (const toolId of ['p2','p3']) {
    const fields = {...parent,toolId,toolName:'write_file'};
    add('tool_start',fields);
    add('tool_end',{...fields,isError:false});
  }
  const parentToolCalls = omit ? 1 : 3;
  const tools = readings+parentToolCalls;
  add('run_settled',{status:omit?'failed':'completed',parentToolCalls,childToolCalls:readings,toolCalls:tools});
  const stats = {status:omit?'budget':'completed',childTools:readings,requests,missingUsage:Number(omit)};
  const group = (total,failed=[]) => ({total,passed:total-failed.length,failed});
  const data = {source:'scripted',worker,task:task.id,changedFiles:omit?0:2,patchSha256:'b'.repeat(64),
    metrics:{mode,count,omitUsage:omit,parentRequests,childRequests,rejected:fallback,fallback,
      missingEvents:Number(omit),verified,delivered:verified,...stats},
    report:{...stats,agentMode:mode,tools,trace,model:marker,runId:marker,requested:0,delegated:width,usageBlocked:omit,
      scheduling:{gapMs:0,peakInFlight:width,overlapMs:width===2?1.5:0},reservedCny:omit?0.3:0.1,peakCostCny:0.1},
    grade:{status:omit?'failed':'passed',passed:!omit,reason:omit?'no-patch':null,
      revision:task.revision,rubric:task.rubric,version:VERIFIER,taskVersion:VERSION,
      target:group(task.targetCount,omit?[marker]:[]),regression:group(task.regressionCount)}};
  return {...data,failures:quotaProblems(data)};
}

async function batch(t) {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()),'private_canary_'));
  t.after(()=>temp.remove());
  const save = async (cell,content) => writeFile(join(temp.path,cell.slot,'probe.json'),content);
  for (const cell of quotaCases) {
    const data = fixture(cell);
    assert.deepEqual(data.failures,[]);
    await mkdir(join(temp.path,cell.slot));
    await save(cell,JSON.stringify(data));
  }
  return {dir:temp.path,save,html:join(temp.path,'quota-report.html')};
}

test('six controls, including expected stops, render only safe metrics in self-contained HTML',async t=>{
  const {dir,html} = await batch(t);
  assert.equal(await quotaReport(dir),6);
  const page = await readFile(html,'utf8');
  assert.equal(page.match(/<details\b/g).length,6);
  assert.equal(page.match(/主任务停止/g).length,4);
  assert.match(page,/6 \/ 6/);
  assert.match(page,/超限回退，主任务完成/);
  assert.match(page,/缺回执时主动停止也符合预期/);
  assert.match(page,/default-src 'none'/);
  assert.doesNotMatch(page,/private_canary|<script|src=|href=|[a-f0-9]{64}|queue-01|d1\.t/);
  await assert.rejects(quotaReport(dir));
  assert.equal(await readFile(html,'utf8'),page);
});

test('unexpected concurrency and post-alert activity are reported in expanded cards',async t=>{
  const {dir,save,html} = await batch(t);
  const cell = quotaCases.find(c=>c.mode==='ultra' && c.count===7);
  const bad = fixture(cell);
  Object.assign(bad.report.scheduling,{peakInFlight:1,overlapMs:0});
  bad.failures=quotaProblems(bad);
  await save(cell,JSON.stringify(bad));
  const stopped = quotaCases.find(c=>c.omit);
  const resumed = fixture(stopped);
  resumed.report.trace.splice(-1,0,{schema:2,type:'request_start'});
  await save(stopped,JSON.stringify(resumed));
  const result = spawnSync(process.execPath,[fileURLToPath(new URL('../runner/quota-report.mjs',import.meta.url)),dir],
    {encoding:'utf8'});
  assert.equal(result.status,1);
  assert.doesNotMatch(result.stdout+result.stderr,/private_canary/);
  const page = await readFile(html,'utf8');
  assert.match(page,/4 \/ 6/);
  assert.match(page,/请求并发与档位不符/);
  assert.match(page,/写入或停止顺序异常/);
  assert.equal(page.match(/class="bad" open/g).length,2);
});

test('foreign sources, mismatched slots, inconsistent or corrupt summaries do not produce a partial report',async t=>{
  const {dir,save,html} = await batch(t);
  const cell = quotaCases[1];
  const data = fixture(cell);
  for (const changed of [
    {...data,source:'live'}, {...data,worker:'c'.repeat(64)}, fixture(quotaCases[0]),
    {...data,task:marker}, {...data,failures:[marker]}, {...data,metrics:{...data.metrics,verified:1}},
    {...data,report:{...data.report,trace:[]}}, {...data,grade:{...data.grade,revision:marker}},
    {...data,report:{...data.report,scheduling:{gapMs:1000}}}, {...data,report:{...data.report,childTools:marker}},
    '{', Buffer.alloc(1024*1024+1)
  ]) {
    await save(cell, typeof changed==='string'||Buffer.isBuffer(changed) ? changed : JSON.stringify(changed));
    await assert.rejects(quotaReport(dir),e=>!e.message.includes('private_canary'));
    await assert.rejects(stat(html),{code:'ENOENT'});
  }
});
