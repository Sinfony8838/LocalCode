// Scripted request/response acceptance. Never starts a provider or reads a key.
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hash, suite } from '../tasks/suite.mjs';
import { drive, finalize, WORKER } from './drive.mjs';
import { capture } from './matrix.mjs';
import { scriptedActions } from './replay.mjs';
import { MODEL } from './budget.mjs';

const taskId = 'ledger-03';
const injectedDelayMs = 250;
export const arms = [
  {slot:'off', agentMode:'off', serial:true},
  {slot:'legacy-c', serial:true},
  {slot:'auto-serial', agentMode:'auto', serial:true},
  {slot:'auto', agentMode:'auto', serial:false},
  {slot:'ultra', agentMode:'ultra', serial:false},
];
const targets = {
  owner:{ path:'lib/presentation.js', line:3, source:'  owner: row.org,', finding:'导出的机构名直接取自 row.org。' },
  labels:{ path:'lib/labels.js', line:1, source:'exports.visibleLabels = (labels, options) => labels.slice();',
    finding:'可见标签当前复制整个标签数组。' },
};
const citation = t => t.path+':'+t.line;
const text = m => Array.isArray(m.content) ? m.content.map(p=>p.text).join('\n') : m.content ?? '';
const save = (file,value) => writeFile(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});

function childReply(key, read) {
  const target = targets[key];
  const delta = read ? {role:'assistant', tool_calls:[{index:0,id:'read-'+key,type:'function',
    function:{name:'read_file',arguments:JSON.stringify({path:target.path})}}]}
    : {role:'assistant',content:citation(target)+' '+target.finding};
  const chunk = (delta,finish_reason) => 'data: '+JSON.stringify({
    id:'child-'+key,model:MODEL,object:'chat.completion.chunk',created:1,
    choices:[{index:0,delta,finish_reason}],
    ...(finish_reason && {usage:{prompt_tokens:1000,completion_tokens:100}}),
  })+'\n\n';
  return new Response(chunk(delta,null)+chunk({},read?'tool_calls':'stop')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

// The parent never calls explore_codebase. All five arms see the same parent
// actions and reference patch. Only actual child requests elicit child replies.
export function dispatchMock(patch) {
  const parent = scriptedActions([['read_file',{path:'index.js'}],
    ...Object.entries(patch).map(([path,content])=>['write_file',{path,content}])]);
  const observed = { parentRequests:0, childRequests:0, reviewPrompts:0, read:[], cited:[], delivered:[] };
  async function send(body,signal) {
    const { messages, tools } = JSON.parse(body);
    const system = messages.filter(m=>m.role==='system').map(text).join('\n');
    const names = tools.map(t=>t.function.name);
    if (!system.includes('只读代码探索子代理')) {
      if (!names.includes('edit_file')) throw Error('Unexpected parent tools');
      observed.parentRequests++;
      // Only credit citations visible before the first write.
      if (observed.parentRequests === 2) {
        const entry = messages.filter(m=>m.role==='tool').map(text).join('\n');
        observed.delivered = Object.keys(targets).filter(k=>entry.includes(citation(targets[k])));
      }
      return parent(body);
    }
    observed.childRequests++;
    if (!names.includes('read_file') || names.some(n=>!['list_files','read_file','read_outline','search'].includes(n))) {
      throw Error('Unexpected child capabilities');
    }
    const goal = system.match(/探索目标：([^\n]+)/)?.[1] ?? '';
    const key = /标签|internal:/i.test(goal) ? 'labels' : /owner|alias|别名/i.test(goal) ? 'owner' : null;
    if (!key) throw Error('Unexpected child question');
    const target = targets[key];
    const results = messages.filter(m=>m.role==='tool');
    if (!results.length) {
      observed.read.push(key);
      if (/独立核查|独立验证|独立复核/.test(goal)) observed.reviewPrompts++;
    } else {
      const content = text(results[0]);
      if (results.length !== 1 || !content.startsWith(target.path+'（共 ') ||
          !content.split(/\r?\n/).includes(target.line+': '+target.source)) {
        throw Error('Cannot supply a citation for an unobserved line');
      }
      observed.cited.push(key);
    }
    // Identical simulated service time in serial and parallel arms. No barrier
    // or orchestration here. The request scheduler alone controls admission.
    await delay(injectedDelayMs,undefined,{signal});
    return childReply(key,!results.length);
  }
  return { send, observed };
}

export function dispatchMetrics(trace) {
  const starts = trace.filter(e=>e.type==='delegation_start');
  const ends = trace.filter(e=>e.type==='delegation_end');
  const requests = trace.filter(e=>e.type==='delegation_request' && e.source!=='system');
  const parentCalls = trace.filter(e=>e.type==='tool_start' && e.actor==='parent');
  const verified = ends.filter(e=>e.status==='completed' && e.reason==='verified' &&
    e.citationCount===1 && e.verifiedCount===1);
  return {
    modelRequests:requests.length,
    parentExploreCalls:parentCalls.filter(e=>e.toolName==='explore_codebase').length,
    systemProposals:trace.filter(e=>e.type==='delegation_proposal' && e.source==='system').length,
    systemStarts:starts.filter(e=>e.source==='system').length,
    totalStarts:starts.length,
    verified:verified.length,
    paired:ends.length===starts.length && new Set(starts.map(e=>e.delegationId)).size===starts.length &&
      starts.every(e=>e.delegationId && verified.some(v=>v.delegationId===e.delegationId)),
  };
}

export function problems(result) {
  const {agentMode,serial,status,grade,trace,scheduling:s,observed:o} = result;
  const m = dispatchMetrics(trace);
  const n = agentMode==='auto' || agentMode==='ultra' ? 2 : 0;
  const expected = n ? 'labels,owner' : '';
  const failures = [];
  if (status!=='completed' || !grade.passed || !result.patchSha256 || result.changedFiles!==2) failures.push('patch');
  if (result.missingUsage!==0 || result.requests!==4+n*2 || o.parentRequests!==4 || o.childRequests!==n*2 ||
      trace.filter(e=>e.type==='model_usage' && e.input>0 && e.output>0).length!==result.requests) failures.push('usage');
  const run = trace.find(e=>e.type==='run_start');
  const capability = trace.find(e=>e.type==='capabilities');
  if (run?.agentMode!==agentMode || run?.delegationPolicy!==(agentMode==='off'?'solo':'gated') ||
      capability?.canDelegate!==(agentMode!=='off') || o.reviewPrompts!==(agentMode==='ultra'?n:0)) failures.push('mode');
  if (m.modelRequests || m.parentExploreCalls || m.systemProposals!==n || m.systemStarts!==n || m.totalStarts!==n || !m.paired ||
      trace.some(e=>e.type==='delegation_start' && e.agentMode!==agentMode)) failures.push('dispatch');
  if ([o.read,o.cited,o.delivered].some(a=>a.toSorted().join()!==expected) || m.verified!==n) failures.push('evidence');
  const settled = trace.find(e=>e.type==='run_settled');
  if (result.childTools!==n || settled?.childToolCalls!==n || settled?.toolCalls!==n+3 ||
      trace.some(e=>e.type==='tool_rejected' || (e.type==='tool_end' && e.isError) ||
      (e.type==='tool_start' && e.actor==='child' && e.toolName!=='read_file'))) failures.push('tools');
  if (!s || s.serial!==serial || s.gapMs!==0 || s.grants!==result.requests || s.cancelledWaits!==0 || (n && !serial
    ? s.peakInFlight!==2 || !(s.overlapMs>0) : s.peakInFlight!==1 || s.overlapMs!==0)) failures.push('concurrency');
  return failures;
}

export async function dispatchDemo(dir) {
  const task = await suite(taskId);
  const frozen = JSON.parse(await readFile(new URL('../tasks/engineering-1.json',import.meta.url),'utf8'))
    .find(t=>t.id===taskId);
  if (frozen.split!=='development' || task.revision!==frozen.revision || task.rubric!==frozen.rubric) {
    throw Error('Dispatch fixture drift');
  }
  const worker = hash(await readFile(WORKER));
  await save(join(dir,'manifest.json'),{schema:1,source:'scripted',task:frozen,worker,arms,injectedDelayMs});
  const rows = [];
  for (const arm of arms) {
    if (hash(await readFile(WORKER))!==worker) throw Error('Worker changed during dispatch demo');
    const trialDir = join(dir,arm.slot);
    await mkdir(trialDir);
    const projectPath = join(trialDir,'worktree');
    const prompt = await task.prepare(projectPath);
    const {send,observed} = dispatchMock(task.control('reference'));
    const report = await drive({trialDir,projectPath,prompt,send,policy:'gated',agentMode:arm.agentMode,
      serial:arm.serial,offline:true});
    const {grade,...artifact} = await capture(task,projectPath,trialDir);
    const {trace} = finalize(report,grade);
    const {runId,status,durationMs,childTools,requests,missingUsage,scheduling} = report;
    const result = {...arm,source:'scripted',task:taskId,worker,runId,status,durationMs,childTools,requests,
      missingUsage,scheduling,observed,trace,metrics:dispatchMetrics(trace),grade,...artifact};
    const failures = problems(result);
    if (rows.length && rows[0].patchSha256!==result.patchSha256) failures.push('patch-mismatch');
    await save(join(trialDir,'result.json'),{...result,failures});
    rows.push({slot:arm.slot,...result.metrics,requests,durationMs,queuedMs:scheduling?.queuedMs,
      overlapMs:scheduling?.overlapMs,patchSha256:result.patchSha256,grade:grade.status,failures});
  }
  await save(join(dir,'summary.json'),{source:'scripted',rows});
  return rows;
}

if (process.argv[1] && await realpath(process.argv[1])===await realpath(fileURLToPath(import.meta.url))) {
  if (process.argv.length!==3 || process.argv[2]!=='--offline') throw Error('Use --offline only');
  const root = fileURLToPath(new URL('../evidence/',import.meta.url));
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,'dispatch-'));
  console.log(dir);
  const rows = await dispatchDemo(dir);
  console.table(rows.map(({patchSha256,failures,...row})=>({...row,failures:failures.join()})));
  if (rows.some(row=>row.failures.length)) throw Error('Unexpected scripted dispatch outcome');
}
