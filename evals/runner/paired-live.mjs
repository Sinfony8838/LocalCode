import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { hash, suite } from '../tasks/suite.mjs';
import { MODEL, MODEL_SNAPSHOT, UNIT, Budget } from './budget.mjs';
import { drive, finalize, WORKER } from './drive.mjs';
import { deepseekRequest, preflight } from './gateway.mjs';
import { capture, plan } from './matrix.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const digest = async file => hash(await readFile(file));
const save = (file, obj) => writeFile(file, JSON.stringify(obj, null, 2) + '\n', {flag:'wx', flush:true});
const inputs = ['paired-live.mjs','matrix.mjs','drive.mjs','budget.mjs','gateway.mjs','../tasks/suite.mjs',
  '../tasks/engineering-1.json','../verifier/index.mjs','../../LocalCode/source/src/main/request-scheduler.ts',
  '../../LocalCode/source/src/agent/telemetry.ts','../../LocalCode/source/package-lock.json',
  '../tasks/queue.mjs','replay.mjs'];
const fingerprints = () => Promise.all(inputs.map(async name => [name, await digest(new URL(name, import.meta.url))]));

export async function pairedPlan() {
  const base = await plan();
  const tasks = base.tasks.filter(t => t.split === 'validation').slice(0, 2);
  if (tasks.map(t => t.id).join() !== 'queue-01,queue-02') throw Error('Validation task order changed');
  const arms = ['solo','gated','auto-serial','auto','ultra'];
  const matrix = arms.flatMap((_,i) => tasks.map(({id:task}, j) => {
    const arm = arms[j === 0 ? i : arms.length - 1 - i];
    return {slot:task+'-'+arm,task,arm,policy:arm==='solo'?'solo':'gated',
      agentMode:arm.startsWith('auto')?'auto':arm==='ultra'?'ultra':undefined, serial:arm==='auto-serial'};
  }));
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  return {...base, source:'live', cap:1, batchCap:10, parallelToolCalls:false, tasks, matrix, worker:await digest(WORKER),
    commit:git('rev-parse','HEAD'), dirty:!!git('status','--porcelain'), node:process.version,
    runner:Object.fromEntries(await fingerprints())};
}

// Reservations are serialized within each cell. Across cells, one exclusive directory
// per slot and no resume keep total liability bounded by the ten one-yuan caps.
export function stopReason(result, ledger, snapshots) {
  if (result.usageBlocked || result.missingUsage || !ledger.rows.length ||
      ledger.rows.some(r => r.charged === null)) return 'unsettled';
  if (ledger.committed > UNIT || ledger.committed / UNIT !== result.reservedCny ||
      ledger.rows.length !== result.requests) return 'ledger';
  for (const r of ledger.rows) snapshots.add(r.snapshot);
  if (snapshots.size !== 1 || ![MODEL,MODEL_SNAPSHOT].includes([...snapshots][0])) return 'model-drift';
  if (!['completed','failed'].includes(result.status) || result.httpStatus !== 200) return 'run-' + result.status;
  if (!['passed','failed'].includes(result.grade.status)) return 'grader';
  if (result.tools > 36 || !result.trace.some(e => e.type === 'capabilities' && e.canDelegate === (result.policy !== 'solo')))
    return 'controls';
  return null;
}

export const planId = manifest => hash(Buffer.from(JSON.stringify(manifest)));
export function checkPlan(manifest, approvedId) {
  if (manifest.dirty || !/^[a-f0-9]{64}$/.test(approvedId) || approvedId !== planId(manifest) ||
      manifest.parallelToolCalls !== false || manifest.cap !== 1 || manifest.batchCap !== 10 ||
      manifest.matrix.length !== 10 || manifest.matrix.length * manifest.cap > manifest.batchCap ||
      new Set(manifest.matrix.map(c => c.slot)).size !== 10) throw Error('Frozen batch mismatch');
}

async function live(manifest, approvedId) {
  checkPlan(manifest, approvedId);
  const directory = join(root, 'evals', 'evidence', 'paired-'+approvedId.slice(0,24));
  await preflight();
  await mkdir(join(root,'evals','evidence'), {recursive:true});
  await mkdir(directory);
  await save(join(directory,'manifest.json'), {...manifest, planId:approvedId, startedAt:new Date().toISOString()});
  console.log(directory);
  let committed = 0, reason = null;
  const snapshots = new Set(), completed = [];
  for (const cell of manifest.matrix) {
    if (committed + UNIT > manifest.batchCap * UNIT || await digest(WORKER) !== manifest.worker ||
        JSON.stringify(Object.fromEntries(await fingerprints())) !== JSON.stringify(manifest.runner))
      throw Error('Batch budget or input mismatch');
    const trialDir = join(directory,cell.slot), projectPath = join(trialDir,'worktree');
    await mkdir(trialDir);
    const task = await suite(cell.task);
    const frozen = manifest.tasks.find(t => t.id === task.id);
    if (task.revision !== frozen.revision || task.rubric !== frozen.rubric) throw Error('Task drift');
    const prompt = await task.prepare(projectPath);
    console.log('Starting',cell.slot,new Date().toISOString());
    const report = await drive({...cell,trialDir,projectPath,prompt,send:deepseekRequest,paired:true,timeout:manifest.timeoutMs});
    const {grade,...artifact} = await capture(task,projectPath,trialDir);
    const result = {...cell,...finalize(report,grade),source:'live',worker:manifest.worker,
      expectedSnapshot:manifest.expectedSnapshot,...artifact};
    await save(join(trialDir,'result.json'),result);
    const ledger = new Budget(join(trialDir,'requests.json'), UNIT);
    committed += ledger.committed;
    completed.push(cell.slot);
    reason = stopReason(result, ledger, snapshots);
    console.log(cell.slot,result.status,grade.status,'requests',result.requests,'delegates',result.delegated,
      'held+settled CNY',committed/UNIT,reason ?? 'ok');
    if (reason) break;
  }
  await save(join(directory,'batch.json'), {completed,reason,committedCny:committed/UNIT,
    remaining:manifest.matrix.slice(completed.length).map(c => c.slot), endedAt:new Date().toISOString()});
  if (reason) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!(args.length === 1 && args[0]==='--plan') && !(args.length === 2 && args[0]==='--live-10-cny'))
    throw Error('Use --plan offline. A live batch requires a separately approved plan digest.');
  const manifest = await pairedPlan();
  if (args[0] === '--plan') console.log(JSON.stringify({planId:planId(manifest), manifest}, null, 2));
  else await live(manifest, args[1]);
}
