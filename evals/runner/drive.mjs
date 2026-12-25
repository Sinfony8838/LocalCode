import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { once } from 'node:events';
import { Budget, MAX_OUTPUT, MODEL, UNIT } from './budget.mjs';
import { deepseekRequest, openGateway } from './gateway.mjs';
import { RequestScheduler, parallelChildren } from '../../LocalCode/source/src/main/request-scheduler.ts';

export const WORKER = fileURLToPath(new URL('../../LocalCode/source/dist/worker.mjs', import.meta.url));
import { projectEvent } from '../../LocalCode/source/src/agent/telemetry.ts';

export function summarize(events) {
  return events.map(projectEvent).filter(Boolean).map(({usage, ...event}) => ({ ...event, ...usage }));
}

export function finalize(report, grade) {
  const trace = [...report.trace];
  const append = (stage, code) => trace.push({ schema: 2, type: 'outcome', stage, code, elapsedMs: report.durationMs });
  if (report.status === 'transport') append('model','transport');
  if (report.status.startsWith('provider_')) append('model','model_error');
  if (['worker_error','timeout','truncated','budget','interrupted'].includes(report.status)) append('run', report.status);
  if (grade.status === 'error') append('grader','grader_error');
  else if (grade.status === 'timeout') append('grader','grader_timeout');
  else if (!grade.passed) append('grader', grade.reason === 'no-patch' ? 'no_patch' : 'checks_failed');
  append('task', grade.status === 'error' ? 'unknown' : grade.passed ? 'passed' : 'task_failed');
  return { ...report, trace, grade };
}

// Paid trials share one provider and credential. Offline trials use isolated local gateways.
const liveScheduler = new RequestScheduler();

export async function drive({ trialDir, projectPath, policy, prompt, send, timeout = 360000,
  agentMode, serial = false, offline = false, paired = false }) {
  if (agentMode !== undefined && !['auto', 'ultra', 'off'].includes(agentMode)) throw Error('Invalid agent mode');
  const dynamic = agentMode === 'auto' || agentMode === 'ultra';
  if (!['solo', 'native', 'gated'].includes(policy) || (dynamic && policy !== 'gated') ||
      (agentMode === 'off' && policy === 'native')) throw Error('Incompatible policy and agent mode');
  if (offline && send === deepseekRequest) throw Error('An offline trial cannot use the live provider');
  const scheduler = offline ? new RequestScheduler(0) : liveScheduler;
  const allowParallel = policy !== 'solo' && parallelChildren(agentMode, 'openai', serial);
  const waits = new Map();
  const scheduling = { serial: !allowParallel, gapMs: offline ? 0 : 1000, queuedMs: 0,
    grants: 0, cancelledWaits: 0, peakInFlight: 0, overlapMs: 0 };
  function finishWait(id, granted) {
    if (!waits.has(id)) return;
    scheduling.queuedMs += performance.now() - waits.get(id);
    waits.delete(id);
    if (granted) scheduling.grants++;
    else scheduling.cancelledWaits++;
  }
  // Time the union of actual overlapping upstream streams, not simultaneous lease holders.
  let inFlight = 0, last = 0;
  function changeActive(delta) {
    const now = performance.now();
    if (inFlight >= 2) scheduling.overlapMs += now - last;
    last = now;
    inFlight += delta;
    scheduling.peakInFlight = Math.max(inFlight, scheduling.peakInFlight);
  }
  const ledger = new Budget(path.join(trialDir, 'requests.json'), paired ? UNIT : undefined);
  const dataDir = path.join(trialDir, 'data');
  await mkdir(path.join(dataDir, 'logs'), { recursive: true });
  const runId = randomUUID();
  const sessionId = randomUUID();
  const gateway = await openGateway(ledger, send, [projectPath, trialDir], {
    requireUsage: dynamic || paired, verifyModel: paired,
    observeRequest() {
      changeActive(1);
      return () => changeActive(-1);
    },
  });
  const started = Date.now();
  let timedOut = false;
  let status = 'worker_error';
  let timer;
  const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','LANG'].filter(k => process.env[k]).map(k => [k,process.env[k]]));
  try {
    const child = fork(WORKER, [], { execArgv: [], cwd: projectPath, env, stdio: ['ignore','ignore','ignore','ipc'] });
    const ended = once(child, 'exit');
    child.on('message', msg => {
      if (!child.connected || msg?.runId !== runId || msg.sessionId !== sessionId) return;
      const id = msg.requestId;
      if (msg.type === 'request_acquire' && id) {
        waits.set(id, performance.now());
        scheduler.acquire('pilot', runId, id, () => {
          if (!child.connected || timedOut) { scheduler.cancel(runId); return; }
          finishWait(id, true);
          child.send({ type: 'request_grant', runId, requestId: id });
        }, allowParallel && msg.child === true);
      }
      if (msg.type === 'request_release' && id) scheduler.release('pilot', runId, id, msg.cooldownUntil);
      if (msg.type === 'request_cancel' && id) { finishWait(id, false); scheduler.cancel(runId, id); }
      if (msg.type === 'approval') child.send({ type: 'approve', runId, approvalId: msg.approval.id, allow: false, scope: 'once' });
      if (msg.type === 'question') child.send({ type: 'answer', runId, questionId: msg.question.id, answers: null });
      if (msg.type === 'settled') { status = msg.status; child.send({ type: 'shutdown' }); }
    });
    timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.send({ type: 'run', runId, sessionId, projectPath, dataDir, evaluation: true, agentMode,
      protectedRoots: [dataDir, path.join(trialDir, 'cache'), path.join(trialDir, 'logs')],
      delegationPolicy: policy, maxToolCalls: 36, thinkingLevel: 'off', prompt, approvalMode: 'ask', workMode: 'execute',
      provider: { id: 'pilot', kind: 'openai', name: 'LocalCode pilot', baseUrl: gateway.url, apiKey: gateway.token,
        model: MODEL, contextWindow: 65536, maxTokens: MAX_OUTPUT, hasKey: true, thinkingLevel: 'off' } });
    await ended;
  } finally {
    clearTimeout(timer);
    scheduler.cancel(runId);
    for (const id of waits.keys()) finishWait(id, false);
    gateway.close();
    changeActive(0);
  }
  const log = await readFile(path.join(dataDir,'logs','agent-' + runId + '.jsonl'),'utf8').catch(() => '');
  const trace = summarize(log.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
  const rows = ledger.rows;
  const sum = prop => rows.reduce((total, r) => total + (r[prop] ?? 0), 0);
  const incomplete = rows.filter(r => r.charged == null);
  return { runId, durationMs: Date.now() - started, model: MODEL, trace, agentMode, scheduling: { ...scheduling },
    status: timedOut ? 'timeout' : gateway.state.stop ?? (gateway.state.truncated ? 'truncated' : status),
    httpStatus: gateway.state.status, requests: rows.length, missingUsage: incomplete.length,
    usageBlocked: gateway.state.usageBlocked,
    input: sum('input'), cached: sum('cached'), output: sum('output'),
    peakCostCny: sum('charged') / UNIT, reservedCny: ledger.committed / UNIT,
    tools: trace.filter(e => e.type === 'tool_start').length,
    childTools: trace.filter(e => e.type === 'tool_start' && e.actor === 'child').length,
    requested: trace.filter(e => e.type === 'delegation_request').length,
    delegated: trace.filter(e => e.type === 'delegation_start').length };
}
