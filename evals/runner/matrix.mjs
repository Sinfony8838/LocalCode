import { catalog, suite, VERSION, VERIFIER, hash } from '../tasks/suite.mjs';
import { MODEL, MODEL_SNAPSHOT, PRICE, LIMIT, UNIT } from './budget.mjs';
import { drive, finalize, WORKER } from './drive.mjs';
import { InvalidPatch } from '../verifier/index.mjs';
import { scriptedActions } from './replay.mjs';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../',import.meta.url));
const policies = ['solo','native','gated'];
const save = (file, data) => writeFile(file, JSON.stringify(data,null,2)+'\n',{flag:'wx',flush:true});
const read = async file => JSON.parse(await readFile(file,'utf8'));
const digest = async file => hash(await readFile(file));

export async function plan() {
  const tasks = [], matrix = [];
  for (const entry of catalog) {
    const { revision, rubric, targetCount, regressionCount } = await suite(entry.id);
    tasks.push({...entry,revision,rubric,targetCount,regressionCount});
  }
  const frozen = await read(new URL('../tasks/engineering-1.json',import.meta.url));
  if (JSON.stringify(tasks) !== JSON.stringify(frozen)) throw Error('Task or rubric drift — review before versioning');
  // Rotate first arm within each family, reverse direction in round two.
  for (const round of [1,2]) {
    for (const [i,task] of tasks.entries()) {
      if (round > 1 && task.split !== 'validation') continue;
      for (let j=0; j<3; j++) {
        const policy = policies[(i + (round === 1 ? j : 4-j)) % 3];
        matrix.push({task:task.id,policy,round,slot:[task.id,policy,round].join('-')});
      }
    }
  }
  return {schema:2, source:'scripted', taskVersion:VERSION, verifier:VERIFIER, model:MODEL,
    expectedSnapshot:MODEL_SNAPSHOT, price:PRICE, cap:LIMIT/UNIT, context:65536, toolLimit:36, timeoutMs:360000,
    thinking:'disabled',temperature:0.2,tasks,matrix};
}

async function controls(task,projectPath,round) {
  const steps = [];
  if (task.id.startsWith('queue-')) {
    // Predictable fault, empty result and successful retry. Never assume that
    // a future live agent will follow this sequence.
    steps.push(['search',{query:'[',isRegex:true}],['search',{query:'no_such_symbol'}],
      ['search',{query:'exports', path:'lib'}]);
  }
  for (const [file,source] of Object.entries(task.control(round === 1 ? 'reference' : 'partial'))) {
    const before = await readFile(path.join(projectPath,file),'utf8');
    // A small unique edit keeps large upstream modules out of the response.
    let start = 0, tail = 0;
    while (start < before.length && before[start] === source[start]) start++;
    while (tail < before.length-start && tail < source.length-start &&
        before.at(-1-tail) === source.at(-1-tail)) tail++;
    start = before.lastIndexOf('\n',Math.max(0,start-100)) + 1;
    const end = before.indexOf('\n',before.length-tail+100);
    tail = end < 0 ? 0 : before.length-end;
    const oldText = before.slice(start,before.length-tail);
    const newText = source.slice(start,source.length-tail);
    if (!oldText || before.split(oldText).length !== 2) throw Error('Ambiguous scripted edit');
    steps.push(['edit_file',{path:file,oldText,newText}]);
  }
  return scriptedActions(steps);
}

export async function capture(task,projectPath,trialDir) {
  let patch;
  try { patch = await task.collect(projectPath); }
  catch (error) {
    const invalid = error instanceof InvalidPatch;
    return {grade:{version:VERIFIER, taskVersion:VERSION, revision:task.revision, rubric:task.rubric,
      passed:false, status:invalid?'failed':'error', reason:invalid?error.message:'verifier-error'}};
  }
  const file = path.join(trialDir,'patch.json');
  await save(file,patch);
  return {patchSha256:await digest(file), changedFiles:Object.keys(patch).length, grade:await task.grade(patch)};
}

export async function offline() {
  const manifest = await plan();
  const directory = path.join(root,'evals','evidence','matrix-'+Date.now());
  await mkdir(directory,{recursive:true});
  const git = args => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  const worker = await digest(WORKER);
  await save(path.join(directory,'manifest.json'),{...manifest,worker,node:process.version,
    commit:git(['rev-parse','HEAD']), dirty:!!git(['status','--porcelain'])});
  console.log(directory);
  let failures = 0;
  for (const cell of manifest.matrix) {
    const { task:id, policy, round, slot } = cell;
    if (await digest(WORKER) !== worker) throw Error('Worker changed during run');
    const trialDir = path.join(directory,slot);
    await mkdir(trialDir);
    const projectPath = path.join(trialDir,'worktree');
    const task = await suite(id);
    const prompt = await task.prepare(projectPath);
    const send = await controls(task,projectPath,round);
    const report = await drive({trialDir,projectPath,policy,prompt,send,offline:true});
    const {grade,...artifact} = await capture(task,projectPath,trialDir);
    const result = {...cell,...finalize(report,grade), source:manifest.source, worker,...artifact};
    await save(path.join(trialDir,'result.json'),result);
    const codes = result.trace.filter(e=>e.toolName==='search' && e.type==='tool_end').map(e=>e.code);
    const capabilities = result.trace.find(e=>e.type==='capabilities');
    const ok = report.status==='completed' && capabilities?.canDelegate === (policy!=='solo') &&
      !report.missingUsage && grade.status === (round===1?'passed':'failed') &&
      (round===1 || grade.reason==='target') && (!id.startsWith('queue-') || codes.join() === 'invalid_regex,no_results,ok');
    console.log(slot,report.status,grade.status,codes.join(),ok?'ok':'unexpected');
    if (!ok) failures++;
  }
  if (failures) throw Error('Unexpected scripted outcomes: '+failures);
  return directory;
}

export async function regrade(directory) {
  const saved = await read(path.join(directory,'manifest.json'));
  const expected = await plan();
  for (const [key,value] of Object.entries(expected)) {
    if (JSON.stringify(saved[key]) !== JSON.stringify(value)) throw Error('Plan mismatch: '+key);
  }
  const results = [];
  const seen = new Set();
  for (const cell of expected.matrix) {
    const {slot, task:id} = cell;
    const dir = path.join(directory,slot);
    try {
      if (!(await lstat(dir)).isDirectory()) throw Error('Invalid trial directory');
      const prev = await read(path.join(dir,'result.json'));
      if (!prev.runId || seen.has(prev.runId)) throw Error('Invalid run ID');
      seen.add(prev.runId);
      if (!prev.patchSha256) { results.push({slot,status:'no-artifact'}); continue; }
      const patchFile = path.join(dir,'patch.json');
      const stat = await lstat(patchFile);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4000000) throw Error('Invalid artifact');
      const bytes = await readFile(patchFile);
      if (Object.entries(cell).some(([k,v]) => prev[k] !== v) || prev.worker !== saved.worker ||
          prev.source !== saved.source || prev.model !== saved.model || hash(bytes) !== prev.patchSha256) {
        results.push({slot,status:'mismatch'});
        continue;
      }
      const grade = await (await suite(id)).grade(JSON.parse(bytes.toString('utf8')));
      results.push({slot,grade,same:grade.status!=='error' && JSON.stringify(grade)===JSON.stringify(prev.grade)});
    } catch (error) {
      results.push({slot,status:error.code === 'ENOENT'?'missing':'error'});
    }
  }
  const identical = results.filter(x=>x.same).length;
  await save(path.join(directory,'regrade-'+Date.now()+'.json'),{verifier:VERIFIER,identical,results});
  console.log('Identical:', identical, '/', expected.matrix.length);
  if (identical !== expected.matrix.length) throw Error('Incomplete or divergent replay');
}

if (process.argv[1] && await realpath(process.argv[1]) === await realpath(fileURLToPath(import.meta.url))) {
  const [, , mode,dir] = process.argv;
  if (mode === '--offline' && process.argv.length===3) await offline();
  else if (mode === '--regrade' && process.argv.length===4) await regrade(path.resolve(dir));
  else throw Error('Use --offline or --regrade <dir>. No live mode.');
}
