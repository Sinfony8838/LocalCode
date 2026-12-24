// A real Electron exit with a scripted, local-only model. No production profile is loaded.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { providerFixture } from '../../LocalCode/source/scripts/provider-fixture.mjs';
import { suite, hash } from '../tasks/suite.mjs';
import { capture } from './matrix.mjs';
import { WORKER } from './drive.mjs';

if (process.argv.length!==3 || process.argv[2]!=='--offline') throw Error('Use --offline only');
const source = resolve(fileURLToPath(new URL('../../LocalCode/source/',import.meta.url)));
const require = createRequire(join(source,'package.json'));
const { _electron: electron } = require('playwright');
const task = await suite('ledger-03');
const frozen = JSON.parse(await readFile(new URL('../tasks/engineering-1.json',import.meta.url),'utf8'))
  .find(t=>t.id===task.id);
assert.equal(task.revision,frozen.revision);
assert.equal(task.rubric,frozen.rubric);
const patch = task.control('reference');
const owner = 'lib/presentation.js', labels = 'lib/labels.js';
const tool = (name,args)=>({tool:{name,args}});
const write = path=>tool('write_file',{path,content:patch[path]});
const save = (dir,name,obj)=>writeFile(join(dir,name),JSON.stringify(obj,null,2)+'\n',{flag:'wx'});
const root = fileURLToPath(new URL('../evidence/',import.meta.url));
await mkdir(root,{recursive:true});
const dir = await mkdtemp(join(root,'ledger-resume-'));
console.log(dir);
const worker = hash(await readFile(WORKER));
const version = require('./package.json').version;
await save(dir,'manifest.json',{task:frozen,source:'scripted',version,worker,agentMode:'off'});

async function until(check,label) {
  for (let i=0;i<500;i++) {
    const value = await check();
    if (value) return value;
    await sleep(75);
  }
  throw Error('Timeout waiting for '+label);
}

async function trial(slot) {
  const trialDir = join(dir,slot);
  const project = join(trialDir,'worktree');
  const home = join(trialDir,'profile');
  const data = join(home,'data');
  await mkdir(data,{recursive:true});
  await save(data,'pets.json',{version:1,enabled:false});
  const prompt = await task.prepare(project);
  const contents = file=>readFile(join(project,file),'utf8');
  const originalLabels = await contents(labels);
  const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH','ComSpec','LANG','PATHEXT']
    .filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  Object.assign(env,{LOCALCODE_HOME:home,LOCALCODE_SKIP_OLLAMA_START:'1',USERPROFILE:home,HOME:home,
    APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local')});
  for (const folder of [env.APPDATA,env.LOCALAPPDATA]) await mkdir(folder);
  const secret = 'ledger-loopback-only';
  const fixture = await providerFixture(secret);
  const model = {providerId:'ledger-mock',modelId:'mock'};
  const count = ()=>fixture.requests.length+fixture.titleRequests.length;
  const profile = join(data,'electron');
  let app, page, release;
  const pageErrors = [];
  async function launch() {
    assert.equal(hash(await readFile(WORKER)),worker);
    const args = ['--disable-gpu-shader-disk-cache','--disable-http-cache',
      '--disk-cache-dir='+join(home,'cache','network-'+Date.now()),source];
    app = await electron.launch({executablePath:require('electron'),cwd:source,args,env,timeout:20000});
    assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile);
    page = await until(()=>app.windows().find(p=>/\/index\.html$/.test(p.url())),'desktop');
    page.on('pageerror',e=>pageErrors.push(e.message));
    await page.getByLabel('任务输入',{exact:true}).waitFor();
  }
  const api = (method,arg)=>page.evaluate(({method,arg})=>window.localcode[method](arg),{method,arg});
  try {
    await launch();
    assert.equal(new URL(fixture.baseUrl).hostname,'127.0.0.1');
    await api('saveProvider',{id:model.providerId,name:'Ledger mock',kind:'openai',baseUrl:fixture.baseUrl,
      model:model.modelId,contextWindow:32768,maxTokens:1024,apiKey:secret});
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},project);
    const p = await api('pickProject');
    const sessionId = (await api('createSession',p.id)).id;
    const state = ()=>api('openSession',sessionId);
    const gate = new Promise(resolve=>{ release=resolve; });
    fixture.queue.push(
      tool('search',{path:'lib',query:'(row',isRegex:true}),
      tool('search',{path:'lib',query:'owner:|exports\\.visibleLabels',isRegex:true}),
      write(owner),{gate,text:'unreachable'});
    const {runId} = await api('send',{sessionId,prompt,agentMode:'off',...model});
    const started = await until(async()=>{
      const s = await state();
      if (s.status==='failed') throw Error(s.error || 'initial run failed');
      return fixture.requests.length===4 && s.tools.at(-1)?.status==='completed' && s;
    },'first durable write');
    assert.deepEqual(started.tools.map(t=>t.name),['search','search','write_file']);
    assert.equal(started.tools[0].isError,true);
    assert.match(started.tools[0].result,/正则|regex/i);
    assert.match(started.tools[1].result,/lib\/presentation\.js:3: +owner: row\.org,/);
    assert.match(started.tools[1].result,/lib\/labels\.js:1: exports\.visibleLabels/);
    assert.equal(await contents(owner),patch[owner]);
    assert.equal(await contents(labels),originalLabels);
    const exited = once(app.process(),'exit');
    await app.evaluate(({app},expected)=>{
      if (app.getPath('userData')!==expected) throw Error('Wrong fixture profile');
      setTimeout(()=>app.exit(83),75);
    },profile);
    await exited; app=undefined; release();
    await sleep(1800);
    const external = '// local change\n'+patch[owner];
    if (slot==='conflict') await writeFile(join(project,owner),external);
    const before = count();
    assert.equal(before,4);
    const firstWrite = await stat(join(project,owner),{bigint:true});
    await launch();
    const interrupted = await state();
    assert.equal(interrupted.status,'interrupted');
    assert.equal(interrupted.runId,runId);
    assert.equal(interrupted.runs.at(-1).agentMode,'off');
    const resume = page.getByRole('button',{name:'核验并继续',exact:true});
    await resume.waitFor();
    assert.equal(count(),before);
    const result = {source:'scripted',slot,initialRequests:before,automaticRequests:0,agentMode:'off'};
    if (slot==='conflict') {
      await assert.rejects(api('resumeInterrupted',{sessionId,runId,...model}),/状态与记录不符/);
      const paused = await state();
      assert.equal(paused.status,'interrupted');
      assert.equal(paused.runId,runId);
      assert.equal(await contents(owner),external);
      assert.equal(await contents(labels),originalLabels);
      assert.equal(count(),before);
      Object.assign(result,{resumeRequests:0,status:'paused',externalPreserved:true});
    } else {
      fixture.queue.push(write(labels),{text:'两处导出逻辑均已更新。'});
      await resume.click();
      const done = await until(async()=>{
        const s = await state();
        if (s.status==='failed') throw Error(s.error || 'resume failed');
        return s.runId!==runId && s.status==='completed' && s;
      },'explicit resume');
      const last = done.runs.at(-1);
      assert.equal(last.resumedFrom,runId);
      assert.equal(last.agentMode,'off');
      assert.deepEqual(last.repairedWrites,[]);
      assert.deepEqual(last.verifiedWrites,[owner]);
      assert.deepEqual(done.tools.filter(t=>t.runId===done.runId).map(t=>[t.name,t.args.path]),[['write_file',labels]]);
      assert.equal(count()-before,2);
      assert.equal(await contents(owner),patch[owner]);
      const artifact = await capture(task,project,trialDir);
      assert.equal(artifact.changedFiles,2);
      assert.equal(artifact.grade.passed,true);
      Object.assign(result,{resumeRequests:2,status:'recovered',...artifact});
    }
    const after = await stat(join(project,owner),{bigint:true});
    assert.equal(after.ino,firstWrite.ino);
    assert.equal(after.mtimeNs,firstWrite.mtimeNs);
    assert.deepEqual(pageErrors,[]);
    assert.deepEqual(fixture.errors,[]);
    assert.equal(fixture.queue.length,0);
    await save(trialDir,'result.json',result);
    console.log(slot,result.status,'resume requests',result.resumeRequests,result.grade?.status ?? '');
    return result;
  } finally {
    release?.();
    fixture.close();
    if (app) await app.close().catch(()=>{});
  }
}

const cases = [];
for (const slot of ['resume','conflict']) cases.push(await trial(slot));
await save(dir,'summary.json',{source:'scripted',version,worker,cases});
