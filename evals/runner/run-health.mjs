// One explicitly selected, bounded JSONL file. Do not discover sessions or consult a provider.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectEvent } from '../../LocalCode/source/src/agent/telemetry.ts';

const maxBytes = 8 * 1024 * 1024;
const messages = {
  invalid_file: '请选择一个本机可读、未链接、已停止写入的 .jsonl 文件，最大 8 MiB。',
  invalid_log: '日志格式、版本或事件关联异常。请保留原件，核对是否混入其他任务或出现损坏。',
  incomplete: '日志未闭合。先确认任务是否仍在运行，再检查是否意外退出或日志写入中断。',
  interrupted: '任务被中止，用户停止或应用关闭均可触发。继续前请核对磁盘上的修改。',
  suspect_local_abort: '子工具超限后出现零用量终止事件，疑似旧版误报。先核对网关回执和版本，暂缓重试。',
  usage_alert: '引擎报告用量异常。请暂停重试，核对请求回执、未结算预留和服务商账单。',
  parent_budget: '主任务工具额度耗尽。先查看现有修改，再缩小剩余任务范围。',
  invalid_arguments: '工具参数连续校验失败。请核对工具参数与任务要求。',
  request_error: '存在请求错误。请核对本地连接和服务端状态，检查是否已有重试。',
  tool_budget: '子任务达到工具上限，已回退。请确认主任务是否补查关键文件。',
  timeout: '子任务超时。请核对模型响应和排队耗时，再考虑缩小调查范围。',
  invalid_citation: '子任务引用未通过核验。请核对原文及文件是否改变。',
  child_error: '子任务执行出错。请结合主任务结果判断是否仍需人工核对。',
  failed: '主任务执行失败。请查看会话错误提示及已保存的修改。',
  completed: '主任务已结束。请检查改动并独立验证任务要求。',
};
const check = ok => { if (!ok) throw Error('Invalid log'); };
const error = code => ({schema:1, status:'unknown', findings:[code], advice:[messages[code]]});

function events(text) {
  check(typeof text === 'string' && text.length > 0 && Buffer.byteLength(text) <= maxBytes);
  const lines = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split('\n',20001);
  check(lines.length <= 20000);
  return lines.map(line => {
    check(line.length <= 16384);
    const raw = JSON.parse(line);
    check(raw?.schema === 2);
    // Apply the same closed vocabulary as the engine, even to tampered input.
    const row = projectEvent(raw);
    check(row && (!Object.hasOwn(raw,'agentMode') || row.agentMode));
    return row;
  });
}

function analyze(rows) {
  const first = rows[0], last = rows.at(-1);
  check(first.type === 'run_start' && first.delegationPolicy && typeof first.evaluation === 'boolean');
  const ended = last.type === 'run_settled';
  check(!ended || ['completed','failed','interrupted'].includes(last.status));
  const status = ended ? last.status : 'incomplete';
  const tools = {parent:0,child:0,errors:0,childRejected:0};
  const children = {modelRequests:0,systemProposals:0,denied:0,started:0,model:0,system:0,
    verified:0,unchecked:0,fallback:0,toolBudget:0,timeout:0,cancelled:0,failed:0};
  const alerts = {usageMissing:0,suspectLocalAbort:0,requestErrors:0,retries:0};
  const pending = new Map(), seen = new Set(), methods = new Map(), flags = new Set();
  const toolIds = new Set();
  const received = new Set(), cancelled = new Set();
  let suspect;
  for (const [i,e] of rows.entries()) {
    if (e.type === 'run_start') check(i === 0);
    if (e.type === 'run_settled') check(i === rows.length - 1);
    const id = e.delegationId;
    if (e.type === 'delegation_request') children.modelRequests++;
    if (e.type === 'delegation_proposal') children.systemProposals++;
    if (e.type === 'delegation_decision') {
      check(typeof e.allowed === 'boolean');
      if (!e.allowed) children.denied++;
    }
    if (e.type === 'delegation_start') {
      check(/^d\d+$/.test(id) && !seen.has(id) && e.source && first.delegationPolicy !== 'solo');
      seen.add(id);
      pending.set(id,e.source);
      children.started++;
      children[e.source]++;
    }
    if (e.type === 'delegation_end') {
      check(pending.has(id) && pending.get(id) === e.source);
      pending.delete(id);
      if (e.status === 'completed') {
        if (e.reason === 'verified') {
          check(first.delegationPolicy === 'gated' && e.citationCount > 0 && e.citationCount === e.verifiedCount);
          children.verified++;
        } else {
          check(e.reason === 'unchecked' && first.delegationPolicy === 'native');
          children.unchecked++;
        }
      } else if (e.status === 'cancelled') {
        check(e.reason === 'cancelled');
        cancelled.add(id);
        children.cancelled++;
      } else {
        check((e.status === 'failed' && first.delegationPolicy === 'native' ||
          e.status === 'fallback' && first.delegationPolicy === 'gated') &&
          ['tool_budget','child_error','timeout','invalid_citation'].includes(e.reason));
        if (e.reason === 'tool_budget') check(e.status === 'fallback');
        children[e.status]++;
        if (e.reason === 'tool_budget') children.toolBudget++;
        if (e.reason === 'timeout') children.timeout++;
        flags.add(e.reason);
      }
    }
    if (e.type === 'tool_start') {
      check(e.actor && e.toolId && !toolIds.has(e.toolId));
      if (e.actor === 'child') check(pending.has(id) && e.toolId.startsWith(id+'.t'));
      else check(e.toolId.startsWith('p'));
      toolIds.add(e.toolId);
      methods.set(e.toolId,e.actor);
      tools[e.actor]++;
    }
    if (e.type === 'tool_end') {
      check(e.actor && methods.get(e.toolId) === e.actor && typeof e.isError === 'boolean');
      if (e.actor === 'child') check(pending.has(id) && e.toolId.startsWith(id+'.t'));
      methods.delete(e.toolId);
      if (e.isError) tools.errors++;
    }
    if (e.type === 'tool_rejected' && e.actor === 'child') {
      check(pending.has(id));
      if (e.code === 'budget_exhausted') tools.childRejected++;
    }
    if (e.type === 'tool_limit' || (e.type === 'tool_rejected' && e.actor === 'parent' &&
        e.code === 'budget_exhausted')) flags.add('parent_budget');
    if (e.type === 'invalid_limit') flags.add('invalid_arguments');
    if (['request_retry','explore_request_retry'].includes(e.type)) alerts.retries++;
    if (['request_error','explore_request_error'].includes(e.type)) alerts.requestErrors++;
    // Look for a child's preceding tool request with usage. No claim about
    // payment or the upstream ledger can be inferred from this log.
    if (e.type === 'explore_request_start') received.delete(id);
    if (e.type === 'model_usage' && e.actor === 'child' && e.stopReason === 'toolUse') {
      const u = e.usage;
      if (u.output > 0 && u.input + u.cacheRead + u.cacheWrite > 0) received.add(id);
      else received.delete(id);
    }
    if (e.type === 'usage_missing') {
      alerts.usageMissing++;
      // An SDK abort can generate a synthetic terminal message. Require
      // adjacency and the same child, including on Ultra.
      const rejected = rows[i-2], message = rows[i-1];
      if (rejected?.type === 'tool_rejected' && rejected.actor === 'child' && rejected.code === 'budget_exhausted' &&
          pending.has(rejected.delegationId) && received.has(rejected.delegationId) &&
          message.type === 'model_usage' && message.actor === 'child' &&
          message.delegationId === rejected.delegationId && ['error','aborted'].includes(message.stopReason) &&
          ['input','output','cacheRead','cacheWrite'].every(key => message.usage[key] === 0)) suspect = rejected.delegationId;
    }
  }
  if (ended) {
    // Legacy native runs can report a parent-only total. Check the separate counters.
    check(last.parentToolCalls === tools.parent && last.childToolCalls === tools.child &&
      last.toolCalls === tools.parent + (first.evaluation || first.delegationPolicy === 'gated' ? tools.child : 0));
    check(!pending.size && (status !== 'completed' || !methods.size));
  }
  // Interrupted, incomplete, competing alerts and ambiguous interleavings
  // retain their regular usage warning. Cancellation alone is insufficient.
  if (status === 'failed' && alerts.usageMissing === 1 && cancelled.has(suspect)) alerts.suspectLocalAbort = 1;
  const findings = [];
  if (status === 'incomplete' || status === 'interrupted') findings.push(status);
  if (alerts.usageMissing > alerts.suspectLocalAbort) findings.push('usage_alert');
  if (alerts.suspectLocalAbort) findings.push('suspect_local_abort');
  if (alerts.requestErrors) findings.push('request_error');
  findings.push(...flags);
  if (status === 'failed' || status === 'completed') findings.push(status);
  return {schema:1,status,mode:first.agentMode ?? 'legacy',policy:first.delegationPolicy,
    evaluation:first.evaluation,elapsedMs:ended ? last.elapsedMs ?? null : null,tools,children,alerts,
    findings,advice:findings.map(key=>messages[key])};
}

export function diagnose(text) {
  try { return analyze(events(text)); }
  catch { return error('invalid_log'); }
}

export async function inspectLog(file) {
  try {
    if (!/\.jsonl$/i.test(file) || /^[\\/]{2}/.test(file) || file.replace(/^[a-z]:[\\/]/i,'').includes(':'))
      return error('invalid_file');
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) return error('invalid_file');
    const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stable = async () => {
        const s = await fd.stat();
        return s.isFile() && s.nlink === 1 && s.dev === before.dev && s.ino === before.ino &&
          s.size === before.size && s.mtimeMs === before.mtimeMs;
      };
      if (!(await stable())) return error('invalid_file');
      const bytes = Buffer.alloc(before.size);
      let n = 0;
      while (n < bytes.length) {
        const {bytesRead} = await fd.read(bytes,n,bytes.length-n,n);
        if (!bytesRead) return error('invalid_file');
        n += bytesRead;
      }
      if (!(await stable())) return error('invalid_file');
      try { return diagnose(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
      catch { return error('invalid_log'); }
    } finally { await fd.close(); }
  } catch { return error('invalid_file'); }
}

function printHealth(r) {
  const {tools:t,children:c,alerts:a} = r;
  if (t) {
    console.log('主任务',r.status,'·',r.mode,'/',r.policy,r.evaluation ? '· 评测' : '',r.elapsedMs == null ? '' : '· '+r.elapsedMs+' ms');
    console.log('工具调用  主任务',t.parent,'子任务',t.child,'错误',t.errors,'子工具被拒',t.childRejected);
    console.log('委派  模型申请',c.modelRequests,'系统提议',c.systemProposals,'未获准',c.denied,
      '实际启动',c.started,'（模型',c.model,'系统',c.system,'）');
    console.log('子任务  引用核验通过',c.verified,'未核验',c.unchecked,'回退',c.fallback,
      '超限',c.toolBudget,'超时',c.timeout,'取消',c.cancelled,'失败',c.failed);
    console.log('请求  错误',a.requestErrors,'重试',a.retries,'引擎用量告警',a.usageMissing,'疑似本地误报',a.suspectLocalAbort);
  }
  for (const action of r.advice) console.log('·',action);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const asJson = args[0] === '--json';
  if (asJson) args.shift();
  if (!asJson && args.length === 1 && args[0] === '--help') {
    console.log('node run-health.mjs [--json] <本地日志.jsonl>\n仅检查一个任务，不读取会话、网关账本或账单。');
  } else {
    const report = args.length === 1 && !args[0].startsWith('-') ? await inspectLog(args[0]) : error('invalid_file');
    if (asJson) console.log(JSON.stringify(report));
    else printHealth(report);
    process.exitCode = report.status === 'unknown' ? 2 : report.status !== 'completed' || report.alerts.usageMissing ? 1 : 0;
  }
}
