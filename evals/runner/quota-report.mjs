// Offline, static artifact. No template ever sees a prompt, raw event, file name,
// task output or arbitrary label from the batch.
import { constants } from 'node:fs';
import { lstat, open, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { quotaCases, quotaProblems } from './child-quota-probe.mjs';
import { diagnose } from './run-health.mjs';
import { suite, VERIFIER, VERSION } from '../tasks/suite.mjs';

const check = ok => { if (!ok) throw Error('Invalid probe'); };
const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 10000;
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const causes = {
  dispatch:'调查启动和结束未按预期配对', concurrency:'请求并发与档位不符', requests:'请求数量不符',
  'missing-receipt':'用量缺失时的停止条件未满足', parent:'主任务或补丁未通过',
  usage:'用量记录不符合预期', budget:'工具上限处理异常', sibling:'核验结果未按预期交给主任务',
  order:'写入或停止顺序异常',
};

async function readProbe(directory,slot) {
  const folder = join(directory,slot);
  check((await lstat(folder)).isDirectory());
  const file = join(folder,'probe.json');
  const stat = await lstat(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 1024*1024);
  const fd = await open(file,constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await fd.read(bytes,offset,bytes.length-offset,offset);
      check(bytesRead > 0);
      offset += bytesRead;
    }
    const after = await fd.stat();
    check(after.isFile() && after.nlink === 1 && after.dev === stat.dev && after.ino === stat.ino &&
      after.size === stat.size && after.mtimeMs === stat.mtimeMs);
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } finally { await fd.close(); }
}

// Select only the milestones that explain the policy outcome. A/B are local
// display positions in start order, unrelated to the identifiers in the log.
function milestones(trace) {
  const labels = new Map(), steps = [];
  const ends = {verified:'引用核验通过', tool_budget:'超限回退', cancelled:'已取消', timeout:'超时',
    invalid_citation:'引用无效', child_error:'调查失败'};
  for (const e of trace) {
    if (e.type==='delegation_start') {
      labels.set(e.delegationId, '调查 '+(labels.size+1));
      steps.push(labels.get(e.delegationId)+' 启动');
    }
    if (e.type==='tool_rejected') steps.push(e.actor==='child' ? '拒绝超额读取' : '主工具被拒');
    if (e.type==='usage_missing') steps.push('用量告警');
    if (e.type==='delegation_end') steps.push(labels.get(e.delegationId)+' '+ends[e.reason]);
    if (e.type==='tool_start' && e.toolName==='write_file') steps.push(e.actor==='parent' ? '主任务写入' : '子任务写入');
    if (e.type==='run_settled') steps.push(e.status==='completed' ? '主任务结束' : e.status==='interrupted' ? '主任务中止' : '主任务停止');
  }
  return steps;
}

function unpack(data,cell,task) {
  const {metrics:m,report:r,grade:g,changedFiles,patchSha256} = data;
  check(data.source==='scripted' && data.task===task.id && digest(data.worker) && digest(patchSha256) && count(changedFiles));
  check(m.mode===cell.mode && m.count===cell.count && m.omitUsage===cell.omit && r.agentMode===cell.mode);
  check(Array.isArray(r.trace) && r.trace.length <= 1024 && r.trace[0]?.evaluation===true &&
    r.trace[0].agentMode===cell.mode && r.trace[0].delegationPolicy==='gated' && r.trace.at(-1)?.type==='run_settled');
  const h = diagnose(r.trace.map(e=>JSON.stringify(e)).join('\n'));
  check(h.status!=='unknown' && h.status!=='incomplete' && m.status===r.status &&
    ['completed','failed','budget','timeout','truncated','interrupted','transport','worker_error'].includes(r.status));
  const {peakInFlight,overlapMs,gapMs} = r.scheduling;
  check(gapMs===0 && count(peakInFlight) && Number.isFinite(overlapMs) && overlapMs>=0 &&
    typeof r.usageBlocked==='boolean' && Number.isFinite(r.reservedCny) && r.reservedCny>=0 &&
    Number.isFinite(r.peakCostCny) && r.peakCostCny>=0 && r.peakCostCny<=r.reservedCny);
  check([m.parentRequests,m.childRequests,m.requests,m.childTools,m.missingUsage,m.delivered,m.verified,
    m.fallback,m.rejected,m.missingEvents].every(count));
  check(m.requests===r.requests && m.missingUsage===r.missingUsage && m.missingUsage<=m.requests &&
    m.childTools===r.childTools && r.childTools===h.tools.child && r.tools===h.tools.child+h.tools.parent &&
    r.delegated===h.children.started && r.requested===h.children.modelRequests &&
    m.rejected===h.tools.childRejected && m.missingEvents===h.alerts.usageMissing &&
    m.fallback===h.children.toolBudget && m.verified===h.children.verified);
  check(g.version===VERIFIER && g.taskVersion===VERSION && g.revision===task.revision && g.rubric===task.rubric &&
    ['passed','failed'].includes(g.status) && g.passed===(g.status==='passed'));
  for (const [group,n] of [[g.target,task.targetCount],[g.regression,task.regressionCount]]) {
    check(group.total===n && count(group.passed) && Array.isArray(group.failed) && group.passed+group.failed.length===n);
  }
  const reason = !changedFiles ? 'no-patch' : g.target.failed.length ? 'target' : g.regression.failed.length ? 'regression' : null;
  check(g.reason===reason && g.passed===(reason===null));
  const failures = quotaProblems(data);
  check(isDeepStrictEqual(failures,data.failures));
  const writes = r.trace.filter(e=>e.type==='tool_start' && e.toolName==='write_file');
  const alert = r.trace.findIndex(e=>e.type==='usage_missing');
  const after = alert<0 ? null : r.trace.slice(alert+1).filter(e=>
    ['request_start','explore_request_start','tool_start'].includes(e.type)).length;
  if (cell.omit ? (after!==0 || writes.length) : (writes.length!==2 || writes.some(e=>e.actor!=='parent') ||
      r.trace.indexOf(writes[0])<=r.trace.findLastIndex(e=>e.type==='delegation_end'))) failures.push('order');
  return {mode:cell.mode,kind:cell.omit ? 2 : cell.count-6, issues:failures.map(key=>causes[key]),
    steps:milestones(r.trace), completed:h.status==='completed', interrupted:h.status==='interrupted',
    childTools:h.tools.child, parentTools:h.tools.parent, rejected:h.tools.childRejected,
    starts:h.children.started, verified:m.verified, fallback:m.fallback, delivered:m.delivered,
    parentRequests:m.parentRequests, childRequests:m.childRequests, peak:peakInFlight,
    missing:m.missingUsage, after, writes:writes.length, blocked:r.usageBlocked,
    held:r.reservedCny>r.peakCostCny, passed:g.passed, empty:!changedFiles,
    target:g.target.passed+'/'+g.target.total, regression:g.regression.passed+'/'+g.regression.total};
}

const styles = `
*{box-sizing:border-box}
body{margin:0;color:#192c3f;background:#f3f5f7;font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1160px;margin:0 auto;padding:0 32px 32px}
nav,header,summary>span,.metrics{display:flex;align-items:center;justify-content:space-between;gap:16px}
nav{padding:17px 0;border-bottom:1px solid #d4dce3;font-size:14px}
nav b{letter-spacing:.2px;font-size:17px}nav b:before{content:">_";color:#007768;margin-right:10px;font:bold 19px monospace}
small,footer,.meta,p{color:#506579;font-size:14px}
h1,h2,h3,p,ol,dl,dd{margin:0}
h1{font-size:clamp(24px,3vw,34px);letter-spacing:-.6px;line-height:1.3;margin-bottom:9px}
header{padding:30px 0 26px}
.score{display:flex;align-items:baseline;gap:12px;white-space:nowrap;color:#116b5a}
.score b{font-size:36px;line-height:1.25}.alert .score{color:#a23523}
.grid{background:white;border:1px solid #d6dee6;border-radius:12px;overflow:hidden}
.row,.columns{display:grid;grid-template-columns:28% 36% 36%;border-top:1px solid #dde4ea}
.columns{background:#203950;color:white;border:none;padding:11px 0}
.columns div{padding:0 21px;font-weight:600}.columns span{font-size:13px;font-weight:400;color:#cddce9;margin-left:10px}
.case{padding:20px;background:#f8fafb}
.case h2{font-size:17px;margin-bottom:5px}.case b{font:600 13px monospace;margin-right:10px;color:#5b7184}
details{min-width:0;border-left:1px solid #dde4ea}
summary{list-style:none;cursor:pointer;padding:17px 21px 15px}
summary::-webkit-details-marker{display:none}
summary:hover,details[open] summary{background:#f4f9fb}
summary:focus-visible{outline:3px solid #3466c1;outline-offset:-3px}
summary strong{font-size:16px}
.tag{font-size:12px;padding:2px 8px;color:#076551;background:#e7f5ef;border-radius:4px;white-space:nowrap}
.bad .tag{color:#a23523;background:#fde9e3}
.meta{display:block;margin:6px 0 8px}
.link{color:#245c97;font-size:13px;font-weight:600}
.link:after{content:"＋";font-size:16px;line-height:1}
details[open] .link:after{content:"－"}
.body{padding:17px 21px 21px}
ol{padding-left:24px}li{padding-left:4px}li::marker{color:#577590;font-size:13px}
h3{font-size:14px;margin:0 0 9px}
dl{border-top:1px solid #dce4eb;margin-top:14px;padding-top:10px;font-size:14px}
dl div{display:flex;justify-content:space-between;padding:3px 0;gap:10px}
dt{color:#52687b}dd{text-align:right;font-weight:600}
.issue{color:#942c1d;margin:0 0 14px}
footer{padding:18px 1px 0}footer b{color:#233e53;margin-right:10px}
.mobile{display:none}
@media(max-width:820px){
 main{padding:0 17px 24px}nav{padding:12px 0}nav small{font-size:12px}
 header{display:block;padding:22px 0 14px}.score{margin-top:10px}.score b{font-size:25px}
 .row{display:block}.columns{display:none}.row:nth-child(2){border:0}
 .case{padding:15px 16px;background:#e9eff3}.case h2{margin-bottom:2px}
 details{border-left:none;border-top:1px solid #dce3e9}
 summary,.body{padding:13px 16px}summary>span{gap:8px}.meta{margin:4px 0}
 summary strong{font-size:15px}.mobile{display:block;font-size:12px;color:#506579;margin-bottom:3px}
}
@media print{body{background:white}main{padding:0}.link{display:none}details{break-inside:avoid}}
`;

const cases = [
  ['读取 6 次','在共享额度内完成调查。主任务收到引用后再写入。'],
  ['申请第 7 次','拒绝超额读取。主任务继续，保留其他调查已核验的结果。'],
  ['缺少用量回执','费用尚待核对。停止后续请求和工具调用，保留预留额度。'],
];
const modeName = mode => mode==='auto' ? 'Auto · High' : 'Ultra';
const fact = (key,value) => `<div><dt>${key}</dt><dd>${value}</dd></div>`;
function detail(c) {
  const normal = !c.issues.length;
  const title = c.interrupted ? '主任务中止' : !c.completed ? '主任务停止'
    : c.fallback ? '超限回退，主任务完成' : '主任务完成';
  const patch = c.empty ? '无补丁' : c.passed ? '补丁通过' : '补丁未通过';
  const label = c.kind===2 ? `告警后新增操作 ${c.after ?? '未知'} · ${c.held ? '保留预留' : '未见预留'}`
    : `子工具 ${c.childTools} 次 · 核验 ${c.verified} 路 · 回退 ${c.fallback} 路`;
  const details = [
    fact('请求数',`主 ${c.parentRequests} · 子 ${c.childRequests} · 并发峰值 ${c.peak}`),
    fact('主任务工具',`${c.parentTools} 次，写入 ${c.writes} 次`),
    fact('子任务工具',`执行 ${c.childTools} 次，拒绝 ${c.rejected} 次`),
    fact('子任务',`启动 ${c.starts} · 核验 ${c.verified} · 回退 ${c.fallback}`),
    fact('主任务写前可见引用',c.writes ? c.delivered+' 条' : '未写入'),
    fact('缺失回执',`${c.missing} 条 · ${c.blocked ? '网关已阻断' : '未触发阻断'}`),
    fact('独立判分',patch),
    fact('已记录检查',`目标 ${c.target} · 回归 ${c.regression}`),
  ].join('');
  return `<details class="${normal ? 'ok' : 'bad'}"${normal ? '' : ' open'}>
    <summary><span class="mobile">${modeName(c.mode)}</span>
      <span><strong>${title}</strong><span class="tag">${normal ? '符合预期' : '需排查'}</span></span>
      <span class="meta">${label}</span>
      <span class="link">${patch} · 事件顺序与明细</span>
    </summary><div class="body">
      ${normal ? '' : '<p class="issue">'+c.issues.join('。')+'。</p>'}
      <h3>关键事件顺序</h3><ol>${c.steps.map(s=>'<li>'+s+'</li>').join('')}</ol>
      <dl>${details}</dl>
    </div></details>`;
}

function render(rows,ok) {
  const grid = cases.map(([title,rule],i)=>`<section class="row">
    <div class="case"><h2><b>0${i+1}</b>${title}</h2><p>${rule}</p></div>
    ${rows.filter(row=>row.kind===i).map(detail).join('')}
  </section>`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>LocalCode · 子任务限额与用量回执</title><style>${styles}</style></head>
    <body><main class="${ok===6 ? 'normal' : 'alert'}">
      <nav><b>LocalCode</b><small>多 Agent 调度 · 离线对照</small></nav>
      <header><div><h1>子任务出错后，主任务该继续吗？</h1>
      <p>固定主任务的读写步骤，改变子任务申请的读取次数或移除一条用量回执。点击单格核对过程。</p></div>
      <div class="score"><b>${ok} / 6</b>符合预期</div></header>
      <div class="grid">
        <div class="columns"><div>情境与预期</div><div>Auto<span>High · 单路调查</span></div><div>Ultra<span>双路调查 · 共享额度</span></div></div>
        ${grid}
      </div>
      <footer><b>如何解读</b>缺回执时主动停止也符合预期。六格使用同一 Worker 构建，模型响应均为脚本模拟。
      这里复核事件、用量记录与已保存的判分结果，未重新执行补丁。数字不能代表模型通过率、真实费用或并行提速。</footer>
    </main></body></html>`;
}

export async function quotaReport(directory) {
  try {
    check(typeof directory==='string' && !/^[\\/]{2}/.test(directory) &&
      !directory.replace(/^[a-z]:[\\/]/i,'').includes(':') && (await lstat(directory)).isDirectory());
    const task = await suite('queue-01');
    const rows = [];
    let worker;
    for (const cell of quotaCases) {
      const data = await readProbe(directory,cell.slot);
      worker ??= data.worker;
      check(data.worker===worker);
      rows.push(unpack(data,cell,task));
    }
    const ok = rows.filter(row=>!row.issues.length).length;
    await writeFile(join(directory,'quota-report.html'),render(rows,ok),{flag:'wx',flush:true});
    return ok;
  } catch { throw Error('请核对六格离线数据、构建一致性、写入权限及是否已有同名报告。'); }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const ok = await quotaReport(process.argv.length===3 ? process.argv[2] : null);
    console.log('已生成 quota-report.html，'+ok+'/6 格符合预期。');
    if (ok!==6) process.exitCode=1;
  } catch (error) {
    console.error(error.message);
    process.exitCode=2;
  }
}
