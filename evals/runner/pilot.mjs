import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareTask, TASK_VERSION, UPSTREAM } from '../tasks/index.mjs';
import { collectPatch, gradePatch, gradeTask, VERIFIER_VERSION } from '../verifier/index.mjs';
import { drive, finalize, WORKER } from './drive.mjs';
import { deepseekRequest, preflight } from './gateway.mjs';
import { MODEL, MODEL_SNAPSHOT, PRICE, LIMIT, UNIT } from './budget.mjs';
import { reviewTransport } from './resume.mjs';

const mode = process.argv[2];
const review = mode === '--review-transport';
const resume = mode === '--continue-12-cny';
const live = mode === '--live-12-cny' || resume;
const regrade = mode === '--regrade';
if (mode === '--preflight') {
  await preflight();
  console.log('DeepSeek lists ' + MODEL + '. No inference sent.');
  process.exit(0);
}
if ((!live && !regrade && !review && mode !== '--offline') || process.argv.length !== (regrade || resume ? 4 : 3))
  throw Error('Use --offline, --regrade <run-dir>, --preflight, --live-12-cny, --review-transport or --continue-12-cny <digest>');
const root = fileURLToPath(new URL('../../',import.meta.url));
const matrix = [
  ['cmd-01','solo'],['cmd-02','native'],['cmd-01','gated'],
  ['cmd-02','solo'],['cmd-01','native'],['cmd-02','gated']
];
const digest = buf => createHash('sha256').update(buf).digest('hex');
const read = async file => JSON.parse(await readFile(file,'utf8'));
const save = (file,value) => writeFile(file, JSON.stringify(value,null,2)+'\n',{flag:'wx',flush:true});
const exists = file => stat(file).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
const dir = regrade ? path.resolve(process.argv[3]) : path.join(root,'evals','evidence',live || review ? 'pilot-v1':'offline-' + Date.now());
const manifestPath = path.join(dir,'manifest.json');
let reviewed;
console.log(dir);
if (!regrade) {
  const entry = { schema:1, source:live || review?'deepseek':'scripted', matrix, model:MODEL, expectedSnapshot:MODEL_SNAPSHOT,
    price:PRICE, cap:LIMIT/UNIT, thinking:'disabled', temperature:0.2,
    taskVersion:TASK_VERSION, verifier:VERIFIER_VERSION, upstream:UPSTREAM.commit, node:process.version,
    worker:digest(await readFile(WORKER)), toolLimit:36, context:65536, timeoutMs:360000,
    commit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim() };
  if (review || resume) {
    const saved = await read(manifestPath);
    if (JSON.stringify(saved) !== JSON.stringify({...entry,commit:saved.commit}) ||
        !/^[a-f0-9]{40}$/.test(saved.commit)) throw Error('Pilot configuration changed');
    // A transport repair may change the broker or CLI. No changes to the
    // engine, tasks, scoring rules or price schedule are allowed mid-batch.
    const changed = execFileSync('git',['diff','--name-only',saved.commit,'--'],{cwd:root,encoding:'utf8'});
    if (changed.split(/\r?\n/).some(p => p && !/^evals\/(runner\/(gateway|pilot|resume)\.mjs|tests\/[\w.-]+\.test\.mjs|README\.md)$/.test(p)))
      throw Error('Unexpected code change since pilot started');
    reviewed = await reviewTransport(dir, saved, entry.commit);
    if (review) {
      console.log(JSON.stringify(reviewed,null,2));
      process.exit(0);
    }
    if (process.argv[3] !== reviewed.digest) throw Error('Transport review mismatch');
    await preflight();
    await save(path.join(dir,'continuation-'+reviewed.digest+'.json'),reviewed);
  } else {
    if (live) await preflight();
    await mkdir(dir,{recursive:true});
    if (!(await exists(manifestPath))) await save(manifestPath,entry);
    const saved = await read(manifestPath);
    if (JSON.stringify(saved)!==JSON.stringify(entry)) throw Error('Pilot configuration changed. Keep the original run intact.');
  }
}

const manifest = await read(manifestPath);
if (manifest.verifier !== VERIFIER_VERSION || manifest.taskVersion !== TASK_VERSION || JSON.stringify(manifest.matrix)!==JSON.stringify(matrix)) throw Error('Task version differs');
const replayResults = [];
function infrastructureFailure(report) {
  return !report.trace.length || report.grade.status === 'error' || report.status === 'worker_error'
    || report.status === 'transport' || report.status.startsWith('provider_');
}
for (const [task,policy] of matrix) {
  const slot = task + '-' + policy;
  const trialDir = path.join(dir,slot);
  const resultFile = path.join(trialDir,'result.json');
  const patchFile = path.join(trialDir,'patch.json');
  if (regrade) {
    if (!(await exists(resultFile))) { replayResults.push({slot, status:'missing'}); continue; }
    const prev = await read(resultFile);
    if (prev.task !== task || prev.policy !== policy || prev.source !== manifest.source || prev.model !== manifest.model)
      throw Error('Record mismatch: ' + slot);
    if (!prev.patchSha256) { replayResults.push({slot, status:'no-artifact'}); continue; }
    if (digest(await readFile(patchFile)) !== prev.patchSha256) throw Error('Patch mismatch: '+slot);
    const grade = await gradePatch(task, await read(patchFile));
    replayResults.push({slot, original:prev.grade, grade, same:JSON.stringify(prev.grade)===JSON.stringify(grade)});
    continue;
  }
  if (reviewed) {
    const prior = reviewed.record.prefix.find(r => r.slot === slot);
    if (prior) {
      if (digest(await readFile(resultFile)) !== prior.result) throw Error('Preserved result changed: '+slot);
      console.log('Preserved',slot,prior.status);
      continue;
    }
  } else if (await exists(resultFile)) {
    const old = await read(resultFile);
    if (old.task !== task || old.policy !== policy || old.source !== manifest.source ||
        old.model !== MODEL || infrastructureFailure(old)) throw Error('Inspect preserved trial: '+slot);
    console.log('Preserved',slot);
    continue;
  }
  // The exclusive directory is also the crash marker. An incomplete paid
  // slot is never silently retried, even after a process restart.
  await mkdir(trialDir);
  const projectPath = path.join(trialDir,'worktree');
  const {prompt} = await prepareTask(task,projectPath);
  const send = live ? deepseekRequest : await (await import('./replay.mjs')).replay(task);
  console.log('Start',slot);
  const report = await drive({trialDir,projectPath,policy,prompt,send,offline:!live});
  let grade,patchSha256;
  try {
    const patch = await collectPatch(task,projectPath);
    await save(patchFile,patch);
    patchSha256 = digest(await readFile(patchFile));
    grade = await gradePatch(task,patch);
  } catch {
    grade = await gradeTask(task,projectPath);
    if (grade.passed) throw Error('Cannot persist replay artifact');
  }
  await save(resultFile,{task,policy,source:manifest.source,continuation:reviewed?.digest,...finalize(report,grade),patchSha256});
  console.log(slot,report.status,grade.status,live?report.reservedCny:'scripted');
  if (infrastructureFailure({...report,grade})) throw Error('Infrastructure stop: '+slot);
  if (!live) {
    const gated = policy === 'gated';
    if (report.status !== 'completed' || !patchSha256 || report.missingUsage ||
        grade.target?.passed !== (task === 'cmd-01' ? 10 : 15) || grade.regression?.passed !== 29 ||
        grade.passed !== (task === 'cmd-02') || report.requested !== (policy === 'solo' ? 0 : 2) ||
        report.delegated !== (policy === 'solo' ? 0 : gated ? 1 : 2) ||
        (gated && (!report.trace.some(e => e.reason === 'duplicate' && !e.allowed) ||
          !report.trace.some(e => e.reason === 'verified' && e.verifiedCount === 1))))
      throw Error('Offline control differs: '+slot);
  }
}
if (regrade) {
  await save(path.join(dir,'regrade-'+Date.now()+'.json'),{verifier:VERIFIER_VERSION,results:replayResults});
  console.log('Regraded',replayResults.length,'identical',replayResults.filter(x=>x.same).length);
  if (replayResults.length !== matrix.length || replayResults.some(x => !x.same || x.grade.status === 'error')) process.exitCode = 1;
}
