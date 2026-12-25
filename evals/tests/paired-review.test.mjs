import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposable, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MODEL, MODEL_SNAPSHOT, PRICE, UNIT, cost } from '../runner/budget.mjs';
import { suite, hash, VERIFIER, VERSION } from '../tasks/suite.mjs';
import { review } from '../runner/paired-review.mjs';
import { planId } from '../runner/paired-live.mjs';

// These fixtures imitate the live file format only inside a disposable directory.
const save = (dir, name, data) => writeFile(join(dir, name + '.json'), JSON.stringify(data));
async function fixture(t) {
  const temp = await mkdtempDisposable(join(tmpdir(),'lc-pair-review-'));
  t.after(() => temp.remove());
  const root = temp.path;
  const tasks = JSON.parse(await readFile(new URL('../tasks/engineering-1.json',import.meta.url),'utf8'))
    .filter(t => ['queue-01','queue-02'].includes(t.id));
  const arms = ['solo','gated','auto-serial','auto','ultra'];
  const matrix = arms.flatMap((_,i) => tasks.map(({id:task}, j) => {
    const arm = arms[j ? 4-i : i];
    return {task,arm,slot:task+'-'+arm,serial:arm==='auto-serial',policy:arm==='solo'?'solo':'gated',
      agentMode:arm.startsWith('auto')?'auto':arm==='ultra'?'ultra':undefined};
  }));
  const manifest = {schema:2,source:'live',matrix,tasks,worker:hash('mock'),commit:'f'.repeat(40),
    model:MODEL,expectedSnapshot:MODEL_SNAPSHOT,price:PRICE,taskVersion:VERSION,verifier:VERIFIER,
    cap:1,batchCap:10,context:65536,toolLimit:36,timeoutMs:360000,thinking:'disabled',temperature:0.2};
  await save(root,'manifest',manifest);
  async function create(index, kind = 'reference') {
    const cell = matrix[index], task = await suite(cell.task);
    const dir = join(root,cell.slot);
    await mkdir(dir);
    const patch = task.control(kind);
    const request = {id:'fake-'+index,promptBound:2000,maxOutput:100,reserved:cost(2000,100),
      input:1000,output:50,cached:500,charged:cost(1000,50,500),snapshot:MODEL,settledAt:new Date().toISOString()};
    const result = {...cell,source:'live',model:MODEL,expectedSnapshot:MODEL_SNAPSHOT,worker:manifest.worker,
      grade:await task.grade(patch),patchSha256:hash(JSON.stringify(patch)),changedFiles:Object.keys(patch).length,
      runId:'run-'+index,durationMs:1500,status:'completed',requests:1,httpStatus:200,missingUsage:0,
      input:1000,cached:500,output:50,peakCostCny:request.charged/UNIT,reservedCny:request.charged/UNIT,
      scheduling:{gapMs:1000,serial:!cell.agentMode||cell.serial,overlapMs:0,peakInFlight:1,queuedMs:30},
      tools:0,childTools:0,requested:0,delegated:0,trace:[
        {schema:2,type:'run_start',evaluation:true,delegationPolicy:cell.policy,agentMode:cell.agentMode,
          contextWindow:65536,maxTokens:4096,toolLimit:36},
        {schema:2,type:'capabilities',canDelegate:cell.arm!=='solo'},
        {schema:2,type:'run_settled',status:'completed',toolCalls:0,parentToolCalls:0,childToolCalls:0},
        {schema:2,type:'outcome',stage:'task',code:kind==='initial'?'task_failed':'passed'},
      ]};
    await save(dir,'requests',[request]);
    await save(dir,'patch',patch);
    await save(dir,'result',result);
    return {dir,request,result};
  }
  return {root,create,manifest};
}

test('a new batch binds its plan digest to the runner and tool protocol', async t => {
  const {root,manifest,create} = await fixture(t);
  const first = await create(0);
  const slots = manifest.matrix.map(c=>c.slot);
  await save(root,'batch',{reason:'controls',completed:slots.slice(0,1),remaining:slots.slice(1),
    committedCny:first.request.charged/UNIT});
  const plan = {...manifest,dirty:false,parallelToolCalls:false,
    runner:Object.fromEntries(Array.from({length:13},(_,i)=>['input-'+i,hash('file-'+i)]))};
  const record = {...plan, planId:planId(plan),startedAt:new Date().toISOString()};
  await save(root,'manifest',record);
  const initial = await review(root);
  assert.deepEqual(initial.report.issues,[]);
  assert.equal(initial.report.summary.eligible,1);
  record.runner['input-2']=hash('other');
  await save(root,'manifest',record);
  const changed = await review(root);
  assert.match(changed.report.issues.join(),/计划摘要/);
  assert.equal(changed.report.summary.eligible,0);
  assert.equal(changed.report.summary.reviewed,1);
});

test('all ten slots regrade independently and keep both attempts and matched comparisons', async t => {
  const {root,create,manifest} = await fixture(t);
  for (let i=0;i<10;i++) {
    const {dir,result} = await create(i,i === 0 ? 'initial' : 'reference');
    if (i !== 1) continue;
    result.delegated = 1;
    result.tools = result.childTools = 1;
    Object.assign(result.trace[2],{childToolCalls:1,toolCalls:1});
    result.trace.splice(2,0,...[
      {type:'delegation_proposal'}, {type:'delegation_start',source:'system',delegationId:'d1'},
      {type:'tool_start',actor:'child',toolName:'search'},
      {type:'tool_end',actor:'child',toolName:'search',isError:true,code:'invalid_regex'},
      {type:'delegation_end',status:'completed',reason:'verified',delegationId:'d1',citationCount:2,verifiedCount:2},
    ].map(e => ({schema:2,...e})));
    await save(dir,'result',result);
  }
  await save(root,'batch',{completed:manifest.matrix.map(c=>c.slot),remaining:[],reason:null,
    committedCny:10*cost(1000,50,500)/UNIT});
  const {report,output} = await review(root);
  assert.deepEqual(report.issues,[]);
  assert.equal(report.summary.eligible,10);
  assert.equal(report.summary.charged,10*cost(1000,50,500));
  assert.equal(report.summary.passed,9);
  assert.equal(report.summary.aliases,10);
  assert.equal(report.rows[0].grade.reason,'no-patch');
  assert.equal(report.rows[1].verified,1);
  assert.equal(report.rows[1].system,1);
  assert.equal(report.rows[1].searchErrors,1);
  assert.equal(report.comparisons[0].pairs[0].delta,1);
  assert.equal(report.comparisons[0].pairs.length,2);
  const md = await readFile(join(output,'report.zh-CN.md'),'utf8');
  assert.match(md,/50\.0%/);
  assert.match(md,/北京空闲/);
  assert.match(md,/别名无法确认底层快照/);
});

test('interrupted trial preserves unreceipted reservation and repeats never overwrite reviews', async t => {
  const {root,manifest} = await fixture(t);
  const [first] = manifest.matrix;
  const dir = join(root,first.slot);
  await mkdir(dir);
  const reserved = cost(100,20);
  await save(dir,'requests',[{id:'not-published',promptBound:100,maxOutput:20,reserved,charged:null}]);
  const a = await review(root);
  assert.equal(a.report.summary.committed,reserved);
  assert.equal(a.report.summary.missingUsage,1);
  assert.equal(a.report.rows[0].status,'unfinished');
  assert.equal(a.report.rows[1].status,'missing');
  const b = await review(root);
  assert.notEqual(a.output,b.output);
  assert.equal(await readFile(join(a.output,'review.json'),'utf8'),await readFile(join(b.output,'review.json'),'utf8'));
  assert.doesNotMatch(JSON.stringify(a.report),/not-published/);
});

test('excludes tampered, malformed and scripted artifacts without copying sensitive strings', async t => {
  const {root,create,manifest} = await fixture(t);
  const a = await create(0), b = await create(1), c = await create(2);
  await save(a.dir,'result',{...a.result,source:'scripted',status:'private-text'});
  await save(b.dir,'requests',[{...b.request,charged:1}]);
  await save(b.dir,'patch',{'lib/untrusted.js':'private-text'});
  await save(c.dir,'result',{...c.result,grade:{...c.result.grade,reason:'private-text'}});
  const {report,output} = await review(root);
  assert.equal(report.summary.eligible,0);
  assert.equal(report.summary.books,1);
  assert.equal(report.rows[0].status,'excluded');
  assert.match(report.rows[1].issues.join(),/账本.*补丁/);
  assert.match(report.rows[2].issues.join(),/复判与原判不符/);
  assert.doesNotMatch(JSON.stringify(report)+await readFile(join(output,'report.zh-CN.md'),'utf8'),/private-text/);
  await save(root,'manifest',{...manifest,source:'scripted'});
  await assert.rejects(review(root),/live manifest/);
});

test('stopped batch marks unstarted slots and reports drift without counting a pass', async t => {
  const {root,manifest,create} = await fixture(t);
  const {dir,request} = await create(0);
  await save(dir,'requests',[{...request,snapshot:'unknown'}]);
  await save(root,'batch',{completed:[manifest.matrix[0].slot],reason:'model-drift',committedCny:request.charged/UNIT,
    remaining:manifest.matrix.slice(1).map(c=>c.slot)});
  manifest.tasks[0].revision = 'mismatch';
  await save(root,'manifest',manifest);
  const {report} = await review(root);
  assert.equal(report.summary.passed,0);
  assert.equal(report.summary.unidentified,1);
  assert.match(report.issues.join(),/漂移/);
  assert.equal(report.rows[1].status,'not-started');
});

test('overruns count at actual usage and retain separate unresolved holds even in a mixed ledger', async t => {
  const {root,create} = await fixture(t);
  const {dir,request} = await create(0);
  const overInput = {...request,id:'long-prompt',input:520000,charged:cost(520000,50,500)};
  const overOutput = {...request,id:'long-answer',output:150,charged:cost(1000,150,500)};
  const hold = {id:'in-flight',promptBound:1000,maxOutput:10,reserved:cost(1000,10),charged:null};
  const bad = {...request,id:'corrupt',charged:1};
  await save(dir,'requests',[request,hold,overInput,bad,overOutput]);
  const {report,output} = await review(root);
  const charged = request.charged + overInput.charged + overOutput.charged;
  assert.equal(report.summary.requests,4);
  assert.equal(report.summary.charged,charged);
  assert.equal(report.summary.committed,charged+hold.reserved);
  assert.equal(report.summary.missingUsage,1);
  assert.equal(report.summary.overruns,2);
  assert.equal(report.summary.eligible,0);
  assert.match(report.rows[0].issues.join(),/超出预留/);
  assert.match(report.rows[0].issues.join(),/单格占用超过预算/);
  assert.match(report.rows[0].issues.join(),/无法核算/);
  assert.match(await readFile(join(output,'report.zh-CN.md'),'utf8'),/用量超出预留 2 条/);
});

test('a validly priced out-of-bounds receipt cannot qualify even below the spending cap', async t => {
  const {root,create,manifest} = await fixture(t);
  const {dir,request} = await create(0);
  const short = {...request,promptBound:999,reserved:cost(999,request.maxOutput)};
  await save(dir,'requests',[short]);
  await save(root,'batch',{reason:'ledger',completed:[manifest.matrix[0].slot],
    remaining:manifest.matrix.slice(1).map(c=>c.slot), committedCny:request.charged/UNIT});
  const {report} = await review(root);
  assert.deepEqual(report.issues,[]);
  assert.equal(report.summary.eligible,0);
  assert.equal(report.summary.overruns,1);
  assert.equal(report.summary.charged,request.charged);
  assert.equal(report.rows[0].grade.passed,true);
});

test('completed labels cannot override missing, duplicate, contradictory or premature settlements', async t => {
  const {root,create,manifest} = await fixture(t);
  const cases = [
    trace => trace.splice(2,1),
    trace => trace.splice(2,0,trace[2]),
    trace => trace[2].status='failed',
    trace => trace[2].childToolCalls=1,
    trace => trace.push({schema:2,type:'request_start'}),
  ];
  for (const [index,mutate] of cases.entries()) {
    const {dir,result} = await create(index);
    mutate(result.trace);
    await save(dir,'result',result);
  }
  const slots = manifest.matrix.map(c=>c.slot);
  await save(root,'batch',{reason:'controls',completed:slots.slice(0,cases.length),
    remaining:slots.slice(cases.length),committedCny:cases.length*cost(1000,50,500)/UNIT});
  const {report} = await review(root);
  assert.deepEqual(report.issues,[]);
  assert.equal(report.summary.reviewed,cases.length);
  assert.equal(report.summary.eligible,0);
  for (const row of report.rows.slice(0,cases.length)) assert.match(row.issues.join(),/运行终态/);
});

test('missing closure and a slot gap block comparisons but preserve per-cell grades and accounting', async t => {
  const {root,create,manifest} = await fixture(t);
  const first = await create(0);
  await create(2); // Same task, second arm. The slot between them was never started.
  const a = await review(root);
  assert.match(a.report.issues.join(),/缺少批次结束记录/);
  const slots = manifest.matrix.map(c=>c.slot);
  await save(root,'batch',{reason:'controls',completed:slots.slice(0,2),remaining:slots.slice(2),
    committedCny:2*first.request.charged/UNIT});
  const b = await review(root);
  assert.match(b.report.issues.join(),/批次清单/);
  for (const {report} of [a,b]) {
    assert.equal(report.summary.eligible,0);
    assert.equal(report.summary.reviewed,2);
    assert.equal(report.summary.charged,2*first.request.charged);
    assert.equal(report.rows[2].grade.passed,true);
    assert.ok(report.comparisons.every(c=>c.pairs.length===0));
  }
});
