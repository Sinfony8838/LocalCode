// Paired, single-turn recovery probe. No live adapter, credentials or network fallback.
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drive, finalize, WORKER } from './drive.mjs';
import { capture } from './matrix.mjs';
import { scriptedActions } from './replay.mjs';
import { MODEL } from './budget.mjs';
import { hash, suite } from '../tasks/suite.mjs';

const taskId = 'ledger-03';
const query = { path:'lib', query:'(row', contextLines:1 };
const targets = [
  ['owner', 'lib/presentation.js', 3, '  owner: row.org,'],
  ['labels', 'lib/labels.js', 1, 'exports.visibleLabels = (labels, options) => labels.slice();'],
];

// The first action has a separate call ID. Future decisions receive the actual
// worker request, including the real tool response, without adding recovery hints.
function initialSearch(arm) {
  const args = { ...query, isRegex:arm === 'fault' };
  const delta = { role:'assistant', tool_calls:[{ index:0, id:'probe-first', type:'function',
    function:{ name:'search', arguments:JSON.stringify(args) } }] };
  const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
    id:'probe', model:MODEL, object:'chat.completion.chunk', created:1,
    choices:[{index:0,delta,finish_reason}],
    ...(finish_reason && { usage:{prompt_tokens:1000,completion_tokens:100} }),
  }) + '\n\n';
  return new Response(chunk(delta,null)+chunk({},'tool_calls')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

// Require complete visible source lines. Ignore assistant text, tool arguments,
// matching filenames, partial lines, and targets mentioned in a patch.
function visibleTargets(name, content) {
  const text = Array.isArray(content) ? content.map(p=>p.text).join('\n') : content;
  if (typeof text !== 'string') return [];
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (const [key,file,number,line] of targets) {
    const prefix = file + ':' + number;
    if (name === 'search' && (lines.includes(prefix+': '+line) || lines.includes(prefix+'- '+line)) ||
        name === 'read_file' && lines[0].startsWith(file+'（共 ') && lines.includes(number+': '+line)) {
      hits.push(key);
    }
  }
  return hits;
}

export function recoveryProbe(arm, respond) {
  if (!['control','fault'].includes(arm) || typeof respond !== 'function') throw Error('Invalid recovery setup');
  let injected = false;
  const seen = new Set();
  const receipts = [];
  async function send(body, signal) {
    if (!injected) {
      injected = true;
      return initialSearch(arm);
    }
    const { messages } = JSON.parse(body);
    const calls = new Map();
    for (const message of messages) {
      if (message.role === 'assistant') {
        for (const call of message.tool_calls ?? []) calls.set(call.id, call.function.name);
      }
      const id = message.tool_call_id;
      if (message.role !== 'tool' || seen.has(id)) continue;
      seen.add(id);
      const name = calls.get(id);
      receipts.push({ name, hits:visibleTargets(name,message.content) });
    }
    return respond(body, signal);
  }
  function measure(trace) {
    const ends = trace.filter(e=>e.type==='tool_end' && e.actor==='parent');
    const first = ends[0];
    const expected = arm === 'fault' ? 'invalid_regex' : 'ok';
    const confirmed = injected && first?.toolName === 'search' && first.code === expected &&
      first.isError === (arm === 'fault') && (arm === 'fault' || first.matchCount > 0);
    const evidenceAt = { owner:null, labels:null };
    // Solo tools execute sequentially. If a request was compacted, cancelled
    // or truncated, do not assign a receipt to any later event by guessing.
    let aligned = 0;
    for (const [i,receipt] of receipts.entries()) {
      const event = ends[i];
      if (!event || event.toolId !== 'p'+(i+1) || event.toolName !== receipt.name) break;
      aligned++;
      if (event.isError || event.code !== 'ok') continue;
      for (const key of receipt.hits) evidenceAt[key] ??= i;
    }
    const steps = Object.values(evidenceAt).filter(n=>n !== null);
    return {
      confirmed, aligned:aligned === ends.length && aligned === receipts.length && aligned > 0,
      evidenceAt, firstEvidence:steps.length ? Math.min(...steps) : null,
      bothEvidence:steps.length === targets.length ? Math.max(...steps) : null,
      repeatedErrors:ends.slice(1).filter(e=>e.isError && (e.repeatCount > 1 || e.code==='repeated_call')).length,
      furtherInvalidRegex:ends.slice(1).filter(e=>e.code==='invalid_regex').length,
    };
  }
  return { send, measure };
}

// Offline positive control only. If the real first result is an error, this
// fixture retries a literal search. Neither this policy nor its patch is part of
// the intervention. A different responder may read, edit, retry, or stop.
function scriptedControl(patch) {
  let respond;
  return (body, signal) => {
    if (!respond) {
      const last = JSON.parse(body).messages.at(-1);
      const steps = [];
      if (last.role === 'tool' && /isRegex/.test(last.content)) steps.push(['search',{...query,isRegex:false}]);
      steps.push(['read_file',{path:'lib/labels.js'}]);
      for (const [path,content] of Object.entries(patch)) steps.push(['write_file',{path,content}]);
      respond = scriptedActions(steps);
    }
    return respond(body,signal);
  };
}

export async function runOfflineTrial(trialDir, arm, respond) {
  const task = await suite(taskId);
  const frozen = JSON.parse(await readFile(new URL('../tasks/engineering-1.json',import.meta.url),'utf8'))
    .find(t=>t.id===taskId);
  if (frozen.split !== 'development' || frozen.revision !== task.revision || frozen.rubric !== task.rubric) {
    throw Error('Unexpected recovery task or verifier drift');
  }
  const probe = recoveryProbe(arm, respond ?? scriptedControl(task.control('reference')));
  const worker = hash(await readFile(WORKER));
  await mkdir(trialDir);
  const projectPath = join(trialDir,'worktree');
  const prompt = await task.prepare(projectPath);
  const report = await drive({trialDir, projectPath, policy:'solo', prompt, send:probe.send, offline:true});
  const { grade, ...artifact } = await capture(task,projectPath,trialDir);
  // Do not present scripted token counts or simulated charges as usage.
  const { trace } = finalize(report,grade);
  const result = {
    schema:1, task:taskId, source:'scripted', arm, policy:'solo', worker,
    runId:report.runId, status:report.status, tools:report.tools, missingUsage:report.missingUsage,
    recovery:probe.measure(trace), grade, ...artifact, trace,
  };
  await writeFile(join(trialDir,'result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  return result;
}

if (process.argv[1] && await realpath(process.argv[1]) === await realpath(fileURLToPath(import.meta.url))) {
  if (process.argv.length !== 3 || process.argv[2] !== '--offline') throw Error('Use --offline only');
  const root = fileURLToPath(new URL('../evidence/',import.meta.url));
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,'recovery-'));
  console.log(dir);
  const results = [];
  for (const arm of ['control','fault']) {
    const result = await runOfflineTrial(join(dir,arm),arm);
    results.push(result);
    console.log('scripted', arm, result.status, result.grade.status, result.recovery);
  }
  if (results[0].worker !== results[1].worker || results.some(({recovery:r,status,grade,missingUsage},i)=>
    !r.confirmed || !r.aligned || r.firstEvidence !== i || r.bothEvidence !== i+1 || r.repeatedErrors ||
    status !== 'completed' || missingUsage || !grade.passed)) throw Error('Unexpected scripted recovery outcome');
}
