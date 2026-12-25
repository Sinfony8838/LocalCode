// No gateway, worker or repository checkout is started. Only the installed suite
// can interpret candidate modules, inside the verifier's isolated WASM guest.
import { lstat, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { suite, VERSION, VERIFIER, hash } from '../tasks/suite.mjs';
import { MODEL, MODEL_SNAPSHOT, PRICE, MAX_OUTPUT, UNIT, cost } from './budget.mjs';

const tasks = ['queue-01', 'queue-02'];
const arms = ['solo', 'gated', 'auto-serial', 'auto', 'ultra'];
const cells = arms.flatMap((_, i) => tasks.map((task,j) => {
  const arm = arms[j === 0 ? i : arms.length - 1 - i];
  return {task, arm, slot: task + '-' + arm, policy: arm === 'solo' ? 'solo' : 'gated',
  agentMode: arm.startsWith('auto') ? 'auto' : arm === 'ultra' ? 'ultra' : undefined,
  serial: arm === 'auto-serial'};
}));
const config = { schema: 2, taskVersion: VERSION, verifier: VERIFIER, model: MODEL,
  expectedSnapshot: MODEL_SNAPSHOT, price: PRICE, cap: 1, batchCap: 10, context: 65536,
  toolLimit: 36, timeoutMs: 360000, thinking: 'disabled', temperature: 0.2 };
const matches = (actual, expected) => Object.entries(expected).every(([key, value]) => equal(actual?.[key], value));
const count = n => Number.isSafeInteger(n) && n >= 0;
const elapsed = n => Number.isFinite(n) && n >= 0;
const sum = (list, field) => list.reduce((total, item) => total + (item[field] ?? 0), 0);
const ratio = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '—';
const yuan = n => (n / UNIT).toFixed(6);
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

async function artifact(dir, name) {
  try {
    const file = join(dir, name + '.json');
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw Error();
    const bytes = await readFile(file);
    return { value: JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)), sha256: hash(bytes) };
  } catch (error) {
    return { error: error.code === 'ENOENT' ? name + ' 缺失' : name + ' 不可读或格式异常' };
  }
}

// Distinguish valid accounting evidence from adherence to the protocol.
// In particular, Budget.settle saves the actual charge *before* reporting an
// exceeded reservation. This charge still counts, even when the run stops.
function verifiable(r) {
  if (!r || typeof r.id !== 'string' || !r.id || !r.promptBound || !r.maxOutput) return false;
  try {
    return r.reserved === cost(r.promptBound, r.maxOutput) &&
      (r.charged === null || (r.input > 0 && count(r.cached) && r.charged === cost(r.input,r.output,r.cached)));
  } catch { return false; }
}

function ledger(records, row, seen) {
  if (!Array.isArray(records) || !records.length) throw Error();
  const totals = { requests: 0, missingUsage: 0, overruns: 0, charged: 0, committed: 0,
    input: 0, cached: 0, output: 0, snapshots: 0, aliases: 0, unidentified: 0 };
  for (const r of records) {
    if (!verifiable(r)) {
      row.issues.push('账本含无法核算的记录，已排除该条');
      continue;
    }
    if (seen.has(r.id)) {
      seen.get(r.id).issues.push('账本请求标识重复');
      row.issues.push('账本请求标识重复，已排除重复项');
      continue;
    }
    seen.set(r.id,row);
    totals.requests++;
    if (r.maxOutput > MAX_OUTPUT || totals.committed + r.reserved > UNIT)
      row.issues.push('请求预留超出单格限制');
    if (r.charged === null) {
      totals.missingUsage++;
      totals.committed += r.reserved;
      continue;
    }
    if (r.input > r.promptBound || r.output > r.maxOutput) totals.overruns++;
    for (const key of ['input', 'cached', 'output', 'charged']) totals[key] += r[key];
    totals.committed += r.charged;
    if (r.snapshot === MODEL_SNAPSHOT) totals.snapshots++;
    else if (r.snapshot === MODEL) totals.aliases++;
    else totals.unidentified++;
    if (typeof r.settledAt !== 'string' || !Number.isFinite(Date.parse(r.settledAt)) ||
        new Date(r.settledAt).toISOString() !== r.settledAt)
      row.issues.push('回执时间异常');
  }
  if (!totals.requests) throw Error();
  if (totals.overruns) row.issues.push('回执用量超出预留，已计入费用');
  if (totals.committed > UNIT) row.issues.push('单格占用超过预算');
  if (totals.missingUsage) row.issues.push('用量回执不全');
  if (totals.unidentified) row.issues.push('模型返回值无法确认');
  return totals;
}

function telemetry(result, row) {
  const trace = result.trace;
  if (!Array.isArray(trace) || trace.some(e => !e || e.schema !== 2)) return row.issues.push('轨迹异常');
  const events = type => trace.filter(e => e.type === type);
  const starts = events('run_start');
  const serial = !['auto', 'ultra'].includes(row.arm);
  const s = result.scheduling;
  if (starts.length !== 1 || trace[0] !== starts[0] || !matches(starts[0], { evaluation: true, delegationPolicy: row.policy,
    agentMode: row.agentMode, contextWindow: config.context, maxTokens: MAX_OUTPUT, toolLimit: config.toolLimit }))
    row.issues.push('运行配置不符');
  if (s?.serial !== serial || s.gapMs !== 1000 || !elapsed(s.overlapMs) || !elapsed(s.queuedMs) ||
      !count(s.peakInFlight) || s.peakInFlight > (serial ? 1 : 2) ||
      (s.overlapMs > 0 && s.peakInFlight !== 2) || s.overlapMs > result.durationMs)
    row.issues.push('调度数据异常');
  else Object.assign(row, { overlapMs: s.overlapMs, queuedMs: s.queuedMs, peakInFlight: s.peakInFlight });
  const children = events('delegation_start'), ends = events('delegation_end');
  const tools = events('tool_start'), done = events('tool_end');
  const search = done.filter(e => e.toolName === 'search');
  const totals = { tools: tools.length, childTools: tools.filter(e => e.actor === 'child').length,
    requested: events('delegation_request').length, delegated: children.length };
  // The driver appends outcome annotations after the worker's final event.
  // A timeout or gateway stop may override the worker's status, never its counters.
  const settled = events('run_settled');
  const expected = {toolCalls:totals.tools, childToolCalls:totals.childTools,
    parentToolCalls:totals.tools - totals.childTools};
  if (['completed','failed','interrupted'].includes(row.status)) expected.status = row.status;
  if (settled.length !== 1 || trace.findLast(e => e.type !== 'outcome') !== settled[0] ||
      !matches(settled[0],expected) || tools.some(e => !['parent','child'].includes(e.actor)) ||
      (row.status === 'completed' && events('usage_missing').length))
    row.issues.push('运行终态缺失、重复或与轨迹不符');
  if (!matches(result, totals) || totals.tools > config.toolLimit ||
      !events('capabilities').some(e => e.canDelegate === (row.policy !== 'solo')))
    row.issues.push('工具或委派配置与计数异常');
  const model = children.filter(e => e.source === 'model').length;
  const system = children.filter(e => e.source === 'system').length;
  const verified = ends.filter(e => e.status === 'completed' && e.reason === 'verified' &&
    count(e.citationCount) && e.citationCount > 0 && e.verifiedCount === e.citationCount).length;
  const ids = new Set(children.map(e => e.delegationId));
  if (model + system !== children.length || ids.size !== children.length || ids.has(undefined) ||
      ends.some(e => !ids.has(e.delegationId)) || new Set(ends.map(e => e.delegationId)).size !== ends.length ||
      ends.length !== children.length || (row.arm === 'solo' && children.length) ||
      (system && !row.agentMode) || verified !== ends.filter(e => e.status === 'completed').length)
    row.issues.push('子代理链路不完整或异常');
  Object.assign(row, totals, { model, system, verified, proposals: events('delegation_proposal').length,
    cancelled: ends.filter(e => e.status === 'cancelled').length,
    engineMissing: events('usage_missing').length,
    childLimit: events('tool_rejected').filter(e => e.actor === 'child' && e.code === 'budget_exhausted').length,
    fallback: ends.filter(e => e.status === 'fallback').length, toolErrors: done.filter(e => e.isError).length,
    searches: search.length, searchErrors: search.filter(e => e.isError && e.code !== 'no_results').length,
    empty: search.filter(e => e.code === 'no_results').length });
}

const noArtifact = ['invalid-directory', 'missing-lib', 'unexpected-file', 'invalid-file', 'bad-encoding',
  'protected-file', 'missing-file', 'verifier-error'];
async function inspect(directory, cell, task, worker, seen) {
  const row = { ...cell, issues: [], status: 'missing' };
  const dir = join(directory, cell.slot); // Fixed paths, never values from manifest.json.
  const stat = await lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) {
    row.issues.push(stat ? '拒绝非常规目录' : '无启动目录');
    return row;
  }
  const file = await artifact(dir, 'result');
  const r = file.value;
  if (r && r.source !== 'live') {
    row.issues.push('来源非真实或未标明，整格排除');
    row.status = 'excluded';
    return row;
  }
  const book = await artifact(dir, 'requests');
  try {
    row.usage = ledger(book.value, row, seen.requests);
    row.ledgerSha256 = book.sha256;
  } catch { row.issues.push(book.error ?? '账本无可核算记录'); }
  if (!r) {
    row.issues.push(file.error ?? '结果为空');
    row.status = 'unfinished';
    return row;
  }
  row.resultSha256 = file.sha256;
  row.status = typeof r.status === 'string' && /^(completed|failed|timeout|interrupted|transport|truncated|worker_error|budget|provider_(changed|unidentified|[1-5]\d\d))$/.test(r.status)
    ? r.status : 'unknown';
  if (row.status === 'unknown') row.issues.push('未知运行状态');
  if (r.usageBlocked || r.httpStatus !== 200) row.issues.push('用量阻断或 HTTP 状态异常');
  if (count(r.durationMs)) row.durationMs = r.durationMs;
  else row.issues.push('耗时异常');
  if (typeof r.runId !== 'string' || !r.runId || seen.runs.has(r.runId)) row.issues.push('运行标识重复或缺失');
  seen.runs.add(r.runId);
  if (!matches(r, { ...cell, worker, model: MODEL, expectedSnapshot: MODEL_SNAPSHOT })) row.issues.push('分组或模型不符');
  if (!matches(r.grade, { version: VERIFIER, taskVersion: VERSION, revision: task.revision, rubric: task.rubric }))
    row.issues.push('原判题目或评分器不符');
  if (row.usage) {
    const { requests, missingUsage, input, output, cached, charged, committed } = row.usage;
    if (!matches(r, {requests, missingUsage, input, output, cached, peakCostCny: charged / UNIT, reservedCny: committed / UNIT}))
      row.issues.push('请求统计与账本不符');
  }
  telemetry(r, row);
  const patch = await artifact(dir, 'patch');
  if (patch.error) {
    row.issues.push(patch.error + (noArtifact.includes(r.grade?.reason) ? '（' + r.grade.reason + '）' : '（无可复判补丁）'));
  } else if (patch.sha256 !== r.patchSha256 || !patch.value || Array.isArray(patch.value) ||
      typeof patch.value !== 'object' || Object.keys(patch.value).length !== r.changedFiles) {
    row.issues.push('补丁摘要或文件数不符');
  } else {
    row.patchSha256 = patch.sha256;
    row.grade = await task.grade(patch.value);
    if (!equal(row.grade, r.grade)) row.issues.push('独立复判与原判不符');
    if (['error','timeout'].includes(row.grade.status)) row.issues.push('复判异常');
  }
  return row;
}

const usable = row => row.status === 'completed' && !!row.grade && !row.issues.length;
function summarize(rows) {
  const books = rows.flatMap(row => row.usage ? [row.usage] : []);
  const complete = rows.filter(usable);
  const fields = ['requests','missingUsage','overruns','input','cached','output','charged','committed','aliases','snapshots','unidentified'];
  return {
    planned: rows.length, results: rows.filter(r => r.resultSha256).length,
    reviewed: rows.filter(r => r.grade).length, eligible: complete.length,
    passed: complete.filter(r => r.grade.passed).length, books: books.length,
    ...Object.fromEntries(fields.map(field => [field, sum(books, field)])),
  };
}

function compare(rows, left, right) {
  const pairs = tasks.flatMap(task => {
    const find = arm => rows.find(row => row.task === task && row.arm === arm);
    const a = find(left), b = find(right);
    if (!usable(a) || !usable(b)) return [];
    return [{task, delta: Number(b.grade.passed) - Number(a.grade.passed),
      durationMs: b.durationMs - a.durationMs, charged: b.usage.charged - a.usage.charged,
      tokens: b.usage.input + b.usage.output - a.usage.input - a.usage.output}];
  });
  return {left, right, pairs};
}

function markdown({rows, summary: t, comparisons, issues, manifestSha256, batchStatus}) {
  const lines = [
    '# LocalCode 双题五组离线复判', '',
    '固定计划 10 格。收到真实结果 ' + t.results + ' 格，重判 ' + t.reviewed + ' 格。' +
      '正常结束且通过复核的有 ' + t.eligible + ' 格，其中补丁通过 ' + t.passed + ' 格。' +
      '运行失败 ' + rows.filter(r => r.status === 'failed').length + ' 格，保留在总表中。仅看配对结果可能低估运行失败的影响。',
    '批次状态为 ' + batchStatus + '。未开始格标记为 not-started，已建目录但无结果标记为 unfinished，缺目录且无批次确认标记为 missing。',
    '清单 SHA-256 为 ' + manifestSha256 + '。' + issues.join('。'), '',
    '## 逐格核对', '',
    '|任务与组别|运行|独立复判|目标|回归|墙钟秒|异常或缺失|',
    '|---|---|---|---:|---:|---:|---|',
  ];
  const add = (...values) => lines.push('| ' + values.map(v => v ?? '—').join(' | ') + ' |');
  const checks = v => v ? v.passed + '/' + v.total : null;
  const seconds = n => elapsed(n) ? (n / 1000).toFixed(3) : null;
  for (const r of rows) add(r.slot, r.status, r.grade?.reason ?? r.grade?.status, checks(r.grade?.target),
    checks(r.grade?.regression), seconds(r.durationMs), r.issues.join('、') || '—');
  lines.push('', '## 账本和费用', '',
    '可核账本 ' + t.books + '/10 份，含 ' + t.requests + ' 条请求预留，缺回执 ' + t.missingUsage + ' 条。' +
    '用量超出预留 ' + t.overruns + ' 条，按可核实用量计入，相关格不参与配对。' +
    '预期 ' + MODEL_SNAPSHOT + '，精确匹配 ' + t.snapshots + ' 次，仅返回 ' + MODEL + ' 别名 ' + t.aliases +
    ' 次，未知 ' + t.unidentified + ' 次。别名无法确认底层快照。', '',
    '单格上限 1 元，整批 10 元。输入未命中、命中、输出每百万 token 高峰分别按 2、0.04、8 元计算。' +
    '北京空闲半价列假定同批已结算用量全部享受半价。两列均为估算，实扣以服务商账单为准。' +
    '占用按高峰结算加未释放预留。缺账本或账本损坏时汇总只覆盖可核部分，破折号表示未知。', '',
    '|任务与组别|请求|缺回执|输入|缓存命中|命中率|输出|高峰元|北京空闲元|占用元|快照/别名/未知|',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  function usage(label, v) {
    const priced = v && v.requests > v.missingUsage;
    add(label,v?.requests,v?.missingUsage,priced ? v.input : null,priced ? v.cached : null,ratio(v?.cached, v?.input),
      priced ? v.output : null, priced ? yuan(v.charged) : null, priced ? yuan(v.charged / 2) : null,
      v ? yuan(v.committed) : null, v ? [v.snapshots,v.aliases,v.unidentified].join('/') : null);
  }
  for (const row of rows) usage(row.slot, row.usage);
  usage('可核合计', t.books ? t : null);
  lines.push('', '## 调度和工具', '',
    'Auto 即 High。申请和提议只代表意向。核实要求引用非空且全部通过校验。' +
    '重叠计量至少两条上游请求同时在途的墙钟并集。搜索错误与零命中分列，搜索次数按返回事件统计。', '',
    '|任务与组别|模型申请|系统提议|模型启动|系统启动|核实|回退|并发峰值|重叠毫秒|排队秒|工具|子工具|工具错误|搜索|搜索错误|零命中|',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) add(r.slot,r.requested,r.proposals,r.model,r.system,r.verified,r.fallback,r.peakInFlight,
    r.overlapMs?.toFixed(3),seconds(r.queuedMs),r.tools,r.childTools,r.toolErrors,r.searches,r.searchErrors,r.empty);
  lines.push('', '## 中断与回执核对', '',
    '引擎记录的缺回执事件与网关未结算请求分别计数。计费只使用网关账本。下表保留运行失败或出现相关事件的格。', '',
    '|组别|子工具超限|子任务取消|引擎缺回执事件|网关未结算|',
    '|---|---:|---:|---:|---:|');
  for (const r of rows) {
    if (r.status !== 'completed' || r.childLimit || r.cancelled || r.engineMissing || r.usage?.missingUsage)
      add(r.slot,r.childLimit,r.cancelled,r.engineMissing,r.usage?.missingUsage);
  }
  lines.push('', '## 同题配对', '',
    '只使用配置一致、回执完整、运行完成且独立复判一致的格。胜负只比较是否通过，差值为右组减左组的每对均值。', '',
    '|左组 → 右组|题号|有效对数|右胜/平/右负|输入加输出差|墙钟差秒|高峰差元|',
    '|---|---|---:|---|---:|---:|---:|');
  for (const {left, right, pairs} of comparisons) {
    const n = pairs.length;
    const mean = field => sum(pairs, field) / n;
    add(left + ' → ' + right, pairs.map(p => p.task).join('、') || '—', n + '/2',
      n ? [1,0,-1].map(v => pairs.filter(p => p.delta === v).length).join('/') : null,
      n ? mean('tokens') : null, n ? (mean('durationMs') / 1000).toFixed(3) : null, n ? yuan(mean('charged')) : null);
  }
  lines.push('', '每组只有两道同系列题，每题一次。顺序、缓存、模型波动和共享限流都可能影响差异。' +
    '只作逐题诊断，不能据此推断普遍收益。摘要核对用于发现记录不一致，无法证明外部来源真实性。' +
    '仅使用本批次带真实来源标记的输入，不引用其他模拟或历史分数。', '');
  return lines.join('\n');
}

export async function review(directory) {
  if (!(await lstat(directory)).isDirectory()) throw Error('Invalid run directory');
  const {value: manifest, sha256: manifestSha256} = await artifact(directory, 'manifest');
  if (manifest?.source !== 'live') throw Error('A live manifest is required');
  const issues = [];
  if ('parallelToolCalls' in manifest || 'planId' in manifest) {
    const {planId, startedAt, ...plan} = manifest;
    if (plan.parallelToolCalls !== false || plan.dirty !== false || !digest(planId) ||
        !plan.runner || Object.keys(plan.runner).length < 10 || !Object.values(plan.runner).every(digest) ||
        planId !== hash(Buffer.from(JSON.stringify(plan)))) issues.push('计划摘要或调用配置不一致');
  }
  if (!matches(manifest, config) || !digest(manifest.worker) || typeof manifest.commit !== 'string' ||
      !/^[a-f0-9]{40}$/.test(manifest.commit)) issues.push('清单配置或版本标识不符');
  if (!Array.isArray(manifest.matrix) || manifest.matrix.length !== cells.length ||
      !cells.every((cell,i) => matches(manifest.matrix[i], cell))) issues.push('矩阵与预设不符');
  const frozen = JSON.parse(await readFile(new URL('../tasks/engineering-1.json', import.meta.url), 'utf8'));
  const definitions = new Map();
  for (const id of tasks) {
    const task = await suite(id);
    const expected = frozen.find(t => t.id === id);
    if (!Array.isArray(manifest.tasks) || !equal(manifest.tasks.filter(t => t?.id === id), [expected]) ||
        !matches(expected, {revision:task.revision, rubric:task.rubric, targetCount:task.targetCount,
          regressionCount:task.regressionCount})) issues.push(id + ' 题目或评分标准漂移');
    definitions.set(id, task);
  }
  const rows = [], seen = { runs: new Set(), requests: new Map() };
  for (const cell of cells) {
    const row = await inspect(directory, cell, definitions.get(cell.task), manifest.worker, seen);
    rows.push(row);
  }
  const batch = await artifact(directory,'batch');
  let batchStatus = '无结束记录，可能运行中或已中断';
  const t = summarize(rows);
  if (t.aliases && t.snapshots) issues.push('同批出现不同模型标记');
  if (batch.value) {
    const {reason, completed, remaining, committedCny} = batch.value;
    batchStatus = reason === null ? '已结束' : typeof reason === 'string' &&
      /^(unsettled|ledger|model-drift|grader|controls|run-(timeout|budget|transport|interrupted|truncated|worker_error|provider_(changed|unidentified|[1-5]\d\d)))$/.test(reason)
      ? '提前停止（' + reason + '）' : '未知结束原因';
    if (batchStatus === '未知结束原因' || !t.results ||
        !equal(completed,cells.slice(0,t.results).map(c => c.slot)) ||
        !equal(completed,rows.filter(r => r.resultSha256).map(r => r.slot)) ||
        rows.slice(t.results).some(r => r.status !== 'missing') ||
        !equal(remaining,cells.slice(t.results).map(c => c.slot)) || committedCny !== t.committed / UNIT ||
        (reason === null && t.results !== cells.length)) issues.push('批次清单与逐格结果或费用不符');
    else for (const row of rows) {
      if (row.status === 'missing' && remaining.includes(row.slot)) row.status = 'not-started';
    }
  } else issues.push(batch.error === 'batch 缺失' ? '缺少批次结束记录，仅展示逐格结果' : '批次清单异常');
  for (const row of rows) {
    if (issues.length) row.issues.push('批次异常，排除配对');
    row.issues = [...new Set(row.issues)];
  }
  const comparisons = [['solo','gated'], ['gated','auto-serial'], ['auto-serial','auto'],
    ['solo','auto'], ['auto','ultra']].map(([a,b]) => compare(rows,a,b));
  const report = {schema:1, source:'live', manifestSha256, batchStatus, issues, summary:summarize(rows), rows, comparisons};
  const output = await mkdtemp(join(directory,'review-'));
  await writeFile(join(output,'review.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  await writeFile(join(output,'report.zh-CN.md'),markdown(report),{flag:'wx'});
  return {output, report};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node paired-review.mjs <run-directory>');
  const {output, report} = await review(resolve(process.argv[2]));
  console.log(output, report.summary);
}
