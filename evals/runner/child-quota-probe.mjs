// Offline worker regression, never a model-quality benchmark.
// Parent actions are fixed. Only the number of proposed child reads and
// the presence of a usage receipt change within each mode.
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, suite } from '../tasks/suite.mjs';
import { drive, WORKER } from './drive.mjs';
import { capture } from './matrix.mjs';
import { MODEL } from './budget.mjs';
import { scriptedActions } from './replay.mjs';

const paths = ['lib/recovery.js','lib/journal.js','lib/limits.js','lib/backoff.js',
  'lib/delivery.js','lib/key.js','index.js'];
const textOf = ({content}) => Array.isArray(content) ? content.map(p=>p.text).join('\n') : content;
export const quotaCases = ['auto','ultra'].flatMap(mode =>
  [[6,false],[7,false],[6,true]].map(([count,omit]) => ({
    mode,count,omit,slot:(mode === 'auto' ? '' : 'ultra-') + (omit ? 'no-receipt' : count)
  })));

function reply(delta, omit) {
  const chunk = (value,finish_reason) => 'data: '+JSON.stringify({
    id:'offline-quota', model:MODEL, object:'chat.completion.chunk', created:1,
    choices:[{index:0,delta:value,finish_reason}],
    ...(finish_reason && !omit && {usage:{prompt_tokens:1000, completion_tokens:100}})
  })+'\n\n';
  return new Response(chunk({role:'assistant',...delta},null)+chunk({},delta.tool_calls?'tool_calls':'stop')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

export async function childQuotaProbe(trialDir, count, omitUsage = false, mode = 'auto') {
  if (!quotaCases.some(c => c.mode===mode && c.count===count && c.omit===omitUsage))
    throw Error('Unknown child quota control');
  const worker = hash(await readFile(WORKER));
  const projectPath = join(trialDir,'worktree');
  const task = await suite('queue-01');
  const prompt = await task.prepare(projectPath);
  const writes = Object.entries(task.control('reference')).map(([path,content])=>['write_file',{path,content}]);
  const parent = scriptedActions([['read_file',{path:'index.js'}],...writes]);
  const width = mode==='ultra' ? 2 : 1;
  const batches = width===2 ? [paths.slice(0,3),paths.slice(3,count)] : [paths.slice(0,count)];
  const ledger = async () => JSON.parse(await readFile(join(trialDir,'requests.json'),'utf8'));
  const cited = new Set();
  let parentRequests = 0, childRequests = 0, started = 0, delivered = 0;
  const send = async (body,signal) => {
    const req = JSON.parse(body);
    const names = req.tools.map(t=>t.function.name);
    const results = req.messages.filter(m=>m.role==='tool');
    if (names.includes('edit_file')) {
      parentRequests++;
      if (parentRequests===2) {
        const firstRead = results.map(textOf).join('\n');
        delivered = [...cited].filter(citation=>firstRead.includes(citation)).length;
      }
      return parent(body);
    }
    if (!names.includes('read_file') || names.some(n=>!['read_file','list_files','read_outline','search'].includes(n)))
      throw Error('Unexpected child capabilities');
    childRequests++;
    if (!results.length) {
      const files = batches[started++];
      // Keep the first Ultra request in flight until its sibling actually
      // reaches the gateway. Never rely on a machine-specific speedup ratio.
      const wait = AbortSignal.any([signal,AbortSignal.timeout(10000)]);
      while (started < width) await delay(10,undefined,{signal:wait});
      return reply({tool_calls:files.map((path,index)=>({
        index,id:'child-'+paths.indexOf(path),type:'function',function:{name:'read_file',arguments:JSON.stringify({path})}
      }))},omitUsage && width===1);
    }
    // Cite a line actually returned to this child, regardless of arrival order.
    const source = textOf(results[0]);
    const file = paths.find(path=>source.startsWith(path+'（共 '));
    if (!file || !source.includes('\n1: ')) throw Error('No source line to cite');
    const citation = file+':1';
    cited.add(citation);
    const omit = omitUsage && cited.size===width;
    if (omit) {
      // Drop the last Ultra receipt only after the other request settled.
      // This separates a missing receipt from an aborted in-flight sibling.
      const wait = AbortSignal.any([signal,AbortSignal.timeout(10000)]);
      while ((await ledger()).filter(r=>r.charged===null).length>1)
        await delay(10,undefined,{signal:wait});
    }
    return reply({content:citation},omit);
  };
  const report = await drive({trialDir,projectPath,prompt,policy:'gated',agentMode:mode,
    send,paired:true,offline:true,timeout:45000});
  const artifact = await capture(task,projectPath,trialDir);
  if (worker !== hash(await readFile(WORKER))) throw Error('Worker changed during quota probe');
  const { trace, status, childTools, missingUsage, requests } = report;
  const ends = trace.filter(e=>e.type==='delegation_end');
  const metrics = {mode,count,omitUsage,status,parentRequests,childRequests,childTools,requests,missingUsage,delivered,
    rejected:trace.filter(e=>e.type==='tool_rejected' && e.actor==='child' && e.code==='budget_exhausted').length,
    missingEvents:trace.filter(e=>e.type==='usage_missing').length,
    delegation:ends[0]?.reason,
    verified:ends.filter(e=>e.status==='completed' && e.reason==='verified' &&
      e.citationCount===1 && e.verifiedCount===1).length,
    fallback:ends.filter(e=>e.status==='fallback' && e.reason==='tool_budget').length};
  return {source:'scripted',task:task.id,worker,metrics,report,...artifact};
}

export function quotaProblems({metrics:m,report:r,grade,changedFiles,patchSha256}) {
  const width = m.mode==='ultra' ? 2 : 1;
  const events = type=>r.trace.filter(e=>e.type===type);
  const starts = events('delegation_start'), ends = events('delegation_end');
  const failed = [];
  if (r.agentMode!==m.mode || starts.length!==width || ends.length!==width ||
      new Set(starts.map(e=>e.delegationId)).size!==width ||
      starts.some(e=>!e.delegationId || e.source!=='system' || !ends.some(x=>x.delegationId===e.delegationId)))
    failed.push('dispatch');
  if (r.scheduling.peakInFlight!==width || (width===2 && !(r.scheduling.overlapMs>0))) failed.push('concurrency');
  if (r.requests!==m.parentRequests+m.childRequests) failed.push('requests');
  const settled = events('run_settled')[0];
  if (m.omitUsage) {
    if (r.missingUsage!==1 || !r.usageBlocked || m.missingEvents!==1 || r.status!=='budget' ||
        m.childRequests!==(width===1 ? 1 : 4) || m.parentRequests!==1 || settled?.status!=='failed' ||
        r.reservedCny<=r.peakCostCny || changedFiles!==0 || grade.reason!=='no-patch') failed.push('missing-receipt');
    return failed;
  }
  if (r.status!=='completed' || !grade.passed || !patchSha256 || changedFiles!==2 ||
      m.parentRequests!==4 || settled?.status!=='completed' || settled.parentToolCalls!==3) failed.push('parent');
  if (r.missingUsage || r.usageBlocked || m.missingEvents ||
      events('model_usage').filter(e=>e.input>0 && e.output>0).length!==r.requests) failed.push('usage');
  const excess = m.count-6;
  const rejected = events('tool_rejected');
  if (r.childTools!==6 || settled?.childToolCalls!==6 || settled.toolCalls!==9 ||
      m.rejected!==excess || rejected.length!==excess || m.fallback!==excess ||
      rejected.some(e=>!ends.some(x=>x.delegationId===e.delegationId && x.reason==='tool_budget')) ||
      events('tool_end').some(e=>e.isError)) failed.push('budget');
  if (m.verified!==width-excess || m.delivered!==m.verified || m.childRequests!==width*2-excess)
    failed.push('sibling');
  return failed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../evidence/',import.meta.url));
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(await realpath(root),'child-quota-'));
  console.log(dir);
  for (const {slot,count,omit,mode} of quotaCases) {
    const trialDir = join(dir,slot);
    await mkdir(trialDir);
    const data = await childQuotaProbe(trialDir,count,omit,mode);
    const failures = quotaProblems(data);
    await writeFile(join(trialDir,'probe.json'),JSON.stringify({...data,failures},null,2)+'\n',{flag:'wx'});
    console.log(slot,data.metrics,data.grade.status,failures);
    if (failures.length) process.exitCode = 1;
  }
}
