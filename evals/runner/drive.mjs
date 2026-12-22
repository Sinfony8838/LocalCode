import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { once } from 'node:events';
import { Budget, MAX_OUTPUT, MODEL, UNIT } from './budget.mjs';
import { openGateway } from './gateway.mjs';

export const WORKER = fileURLToPath(new URL('../../LocalCode/source/dist/worker.mjs', import.meta.url));
const visible = new Set(['run_start','tool_start','tool_end','delegation_request','delegation_decision',
  'delegation_start','delegation_end','run_settled','request_retry','explore_request_retry',
  'request_start','explore_request_start','compaction_start','compaction_end','model_usage']);
const fields = new Set(['type','elapsedMs','policy','actor','toolId','toolName','isError','delegationId',
  'parentToolId','reason','allowed','remainingTools','evidenceCount','citationCount','verifiedCount',
  'status','parentToolCalls','childToolCalls','toolCalls','stopReason','delegationPolicy']);
function summarize(trace) {
  return trace.filter(e => visible.has(e.type)).map(event => {
    const row = Object.fromEntries(Object.entries(event).filter(([k,v]) => fields.has(k) &&
      (typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(v)))));
    if (event.type === 'model_usage') {
      for (const name of ['input','output','cacheRead','cacheWrite']) {
        if (Number.isSafeInteger(event.usage?.[name])) row[name] = event.usage[name];
      }
    }
    return row;
  });
}

export async function drive({ trialDir, projectPath, policy, prompt, send, timeout = 360000 }) {
  const ledger = new Budget(path.join(trialDir, 'requests.json'));
  const dataDir = path.join(trialDir, 'data');
  await mkdir(path.join(dataDir, 'logs'), { recursive: true });
  const runId = randomUUID();
  const gateway = await openGateway(ledger, send, [projectPath, trialDir]);
  const started = Date.now();
  let timedOut = false;
  let status = 'worker_error';
  let timer;
  const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','LANG'].filter(k => process.env[k]).map(k => [k,process.env[k]]));
  try {
    const child = fork(WORKER, [], { execArgv: [], cwd: projectPath, env, stdio: ['ignore','ignore','ignore','ipc'] });
    const ended = once(child, 'exit');
    child.on('message', msg => {
      if (!child.connected) return;
      if (msg.type === 'request_acquire') child.send({ type: 'request_grant', runId, requestId: msg.requestId });
      if (msg.type === 'approval') child.send({ type: 'approve', runId, approvalId: msg.approval.id, allow: false, scope: 'once' });
      if (msg.type === 'question') child.send({ type: 'answer', runId, questionId: msg.question.id, answers: null });
      if (msg.type === 'settled') { status = msg.status; child.send({ type: 'shutdown' }); }
    });
    timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.send({ type: 'run', runId, sessionId: randomUUID(), projectPath, dataDir, evaluation: true,
      protectedRoots: [dataDir, path.join(trialDir, 'cache'), path.join(trialDir, 'logs')],
      delegationPolicy: policy, maxToolCalls: 36, thinkingLevel: 'off', prompt, approvalMode: 'ask', workMode: 'execute',
      provider: { id: 'pilot', kind: 'openai', name: 'LocalCode pilot', baseUrl: gateway.url, apiKey: gateway.token,
        model: MODEL, contextWindow: 65536, maxTokens: MAX_OUTPUT, hasKey: true, thinkingLevel: 'off' } });
    await ended;
  } finally {
    clearTimeout(timer);
    gateway.close();
  }
  const log = await readFile(path.join(dataDir,'logs','agent-' + runId + '.jsonl'),'utf8').catch(() => '');
  const trace = summarize(log.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
  const rows = ledger.rows;
  const sum = prop => rows.reduce((total, r) => total + (r[prop] ?? 0), 0);
  const incomplete = rows.filter(r => r.charged == null);
  return { runId, durationMs: Date.now() - started, model: MODEL, trace,
    status: timedOut ? 'timeout' : gateway.state.stop ?? (gateway.state.truncated ? 'truncated' : status),
    httpStatus: gateway.state.status, requests: rows.length, missingUsage: incomplete.length,
    input: sum('input'), cached: sum('cached'), output: sum('output'),
    peakCostCny: sum('charged') / UNIT, reservedCny: ledger.committed / UNIT,
    tools: trace.filter(e => e.type === 'tool_start').length,
    childTools: trace.filter(e => e.type === 'tool_start' && e.actor === 'child').length,
    requested: trace.filter(e => e.type === 'delegation_request').length,
    delegated: trace.filter(e => e.type === 'delegation_start').length };
}
