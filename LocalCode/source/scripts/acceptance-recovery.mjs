// Local Electron crash/restart acceptance. All fixtures use a new disposable home and a loopback model.
import { _electron as electron } from 'playwright';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { providerFixture } from './provider-fixture.mjs';

const home = path.resolve('../evidence/recovery-' + Date.now());
const project = path.join(home, 'project');
const data = path.join(home, 'data');
await fs.mkdir(project, {recursive:true});
await fs.mkdir(data);
await fs.writeFile(path.join(data,'pets.json'),JSON.stringify({version:1,enabled:false}));
const env = {...process.env, LOCALCODE_HOME:home, LOCALCODE_SKIP_OLLAMA_START:'1'};
delete env.ELECTRON_RUN_AS_NODE;
const executable = process.argv[2] && path.resolve(process.argv[2]);
const fixture = await providerFixture('recovery-fixture-local');
const model = {providerId:'cloud-recovery',modelId:'mock'};
let app, page;
const pageErrors = [];
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label) {
  for(let i=0;i<600;i++) { const value=await fn(); if(value) return value; await sleep(75); }
  throw new Error('Timed out waiting for '+label);
}
async function launch() {
  // The killed Chromium network service may still have outstanding cache handles on Windows.
  // Keep the real application home and credential profile, isolate only disposable browser caches.
  const args = ['--disable-gpu-shader-disk-cache','--disable-http-cache','--disk-cache-dir='+path.join(home,'cache','network-'+Date.now())];
  if (!executable) args.push(process.cwd());
  app=await electron.launch({executablePath:executable || createRequire(import.meta.url)('electron'),args, env, timeout:60000});
  page=await waitFor(()=>app.windows().find(p=>/\/index\.html$/.test(p.url())),'desktop');
  page.on('pageerror',e=>pageErrors.push(e.message));
  await page.getByLabel('任务输入',{exact:true}).waitFor();
}
const api=(method,arg)=>page.evaluate(({method,arg})=>window.localcode[method](arg),{method,arg});
const state=id=>api('openSession',id);
// Rendering a settled round can precede the main process completing its durable index write.
// Retry only an explicit pre-admission rejection, never an ambiguous write.
const undo=(sessionId,file)=>waitFor(async()=>{
  try { await api('undo',{sessionId,path:file}); return true; }
  catch(error) { if(!String(error).includes('请等待所有任务及恢复操作结束')) throw error; return false; }
}, 'idle for undo');
const settle=id=>waitFor(async()=>{
  const s=await state(id);
  if (s.status==='failed'||s.status==='interrupted') throw new Error(s.error || s.status);
  return s.status==='completed' && s;
},'completion');
const contents = name => fs.readFile(path.join(project,name+'.txt'),'utf8');
const original='anchor\n';
const expected='anchor\nadded once\n';
const change=name=>({path:name+'.txt',oldText:'anchor',newText:'anchor\nadded once'});
const results={runtime:executable?'packaged':'source',recovered:[],paused:[],control:0};
let release;
try {
  await launch();
  await api('saveProvider',{id:model.providerId,name:'Recovery mock',kind:'openai',baseUrl:fixture.baseUrl,model:model.modelId,contextWindow:32768,maxTokens:1024,apiKey:'recovery-fixture-local'});
  await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},project);
  const p = await api('pickProject');
  const ids = {};
  for (const name of ['before','after','user','legacy','command','normal','live']) {
    await fs.writeFile(path.join(project,name+'.txt'),original);
    ids[name]=(await api('createSession',p.id)).id;
  }
  fixture.queue.push({tool:{name:'edit_file',args:change('normal')}},{text:'control done'});
  await api('send',{sessionId:ids.normal,prompt:'Control edit',...model});
  await settle(ids.normal);
  assert.equal(await contents('normal'),expected); results.control++;
  // A real interrupted app with a durable tool result, before the final model response.
  const gate=new Promise(resolve=>{release=resolve;});
  const count=fixture.requests.length;
  fixture.queue.push({tool:{name:'edit_file',args:change('live')}},{gate,text:'never consumed'});
  await api('send',{sessionId:ids.live,prompt:'Resume this live edit',agentMode:'ultra',...model});
  await waitFor(async()=>fixture.requests.length===count+2 && (await state(ids.live)).tools.at(-1)?.status==='completed','first write');
  assert.equal(await contents('live'),expected);
  // On Windows Playwright may expose the launcher process rather than the actual Electron
  // browser PID. Exit only this verified test main process, bypassing before-quit handlers.
  const exited=once(app.process(),'exit');
  await app.evaluate(({app}, expectedProfile)=>{
    if (app.getPath('userData') !== expectedProfile) throw new Error('Unexpected test profile');
    setTimeout(()=>app.exit(83),75);
  },path.join(data,'electron'));
  await exited; app=undefined; release();
  await sleep(1800); // Wait for the worker pipe and Chromium singleton handles to drain.
  const previous=fixture.requests.length;
  await launch();
  const live = await state(ids.live);
  assert.equal(live.status,'interrupted');
  assert.equal(live.runs.at(-1).agentMode,'ultra');
  await page.getByRole('button',{name:'核验并继续',exact:true}).waitFor();
  await page.getByText('续做沿用调度档位 Ultra',{exact:true}).waitFor();
  // A draft selection controls a new send only. Recovery retains the saved mode.
  await page.getByRole('combobox',{name:'Agent 调度',exact:true}).selectOption('off');
  assert.equal(fixture.requests.length,previous);
  // The model attempts the same insert under a new run. The file guard must reject it.
  fixture.queue.push({tool:{name:'edit_file',args:change('live')}},{text:'verified'});
  await page.getByRole('button',{name:'核验并继续',exact:true}).click();
  await waitFor(async()=> (await state(ids.live)).runId!==live.runId,'fresh run');
  const completed=await settle(ids.live);
  assert.equal(completed.runs.at(-1).resumedFrom,live.runId);
  assert.equal(completed.runs.at(-1).agentMode,'ultra');
  assert.equal(completed.tools.at(-1).isError,true);
  assert.equal(await contents('live'),expected);
  await undo(ids.live,'live.txt');
  assert.equal(await contents('live'),original);
  results.recovered.push('live');
  await app.close(); app=undefined;

  // Seed real persisted tool starts with the production Store, then terminate a separate
  // writer precisely at durable boundaries. No debug hooks are shipped in the desktop app.
  const helper=path.join(home,'recovery-helper.cjs');
  await build({stdin:{contents:`export {Store} from './src/main/store'; export {writeWorkspaceText} from './src/core/workspace';`,resolveDir:process.cwd()},outfile:helper,bundle:true,platform:'node',format:'cjs'});
  const {Store}=createRequire(import.meta.url)(helper);
  const store = new Store(data); await store.init();
  const writer=path.join(home,'fault-writer.cjs');
  await fs.writeFile(writer,`
    const fs=require('node:fs/promises');
    const {writeWorkspaceText}=require('./recovery-helper.cjs');
    const [mode,params]=process.argv.slice(2), input=JSON.parse(params);
    const rename=fs.rename;
    fs.rename=async(from,to)=>{
      await rename(from,to);
      if(mode==='before' && String(to).endsWith('index.json')) process.exit(83);
      if(mode==='after' && String(to).endsWith(input.relativePath)) process.exit(83);
    };
    writeWorkspaceText(input).then(()=>process.exit(83)).catch(e=>{console.error(e.message);process.exit(1)});
  `);
  for (const name of ['before','after','user','legacy','command']) {
    const sessionId=ids[name];
    if (name==='before') await store.replaceGoal(sessionId,{id:randomUUID(),objective:'Verify pending write',status:'active',budgetMs:900000,activeMs:74123,updatedAt:new Date().toISOString()});
    const {runId}=await store.beginRun(sessionId,'Complete '+name,model.providerId,model.modelId);
    await store.event({type:'tool_start',runId,sessionId,toolCallId:'interrupted',name:name==='command'?'powershell':'edit_file',
      args:name==='command'?{command:'Write-Output fixture'}:change(name)});
    if(name==='command'||name==='legacy') continue;
    const input={...store.sessionWorkspace(sessionId), sessionId,runId,toolCallId:'interrupted',toolInput:change(name),relativePath:name+'.txt',content:expected};
    const out=spawnSync(process.execPath,[writer,name,JSON.stringify(input)],{encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(out.status,83,out.stderr || String(out.error));
    assert.equal(await contents(name),name==='before'?original:expected);
    if(name==='user') await fs.writeFile(path.join(project,name+'.txt'),'user-owned');
  }
  // Use production events for duplicate/out-of-order child counters, then
  // restart through Electron. Parent calls and child calls share one allowance.
  const budgetSession = await store.createSession(p.id);
  const budgetRun = await store.beginRun(budgetSession.id,'Check budget',model.providerId,model.modelId,{agentMode:'auto',toolAllowance:12});
  const receipt = {sessionId:budgetSession.id,runId:budgetRun.runId};
  for(let i=1;i<=3;i++) {
    await store.event({...receipt,type:'tool_start',toolCallId:'r'+i,name:'read_file',args:{path:'normal.txt'}});
    await store.event({...receipt,type:'tool_result',toolCallId:'r'+i,isError:false,result:expected});
  }
  for(const used of [1,2,4,3,4]) await store.event({...receipt,type:'child_usage',used});
  await store.flush();
  // Simulate a pre-scheduling task in this isolated home only.
  const index = JSON.parse(await fs.readFile(store.indexFile,'utf8'));
  const older=index.sessions.find(s=>s.id===ids.after);
  delete older.agentMode; delete older.runs.at(-1).agentMode; delete older.runs.at(-1).childToolCalls;
  await fs.writeFile(store.indexFile,JSON.stringify(index));
  const preflight = fixture.requests.length;
  await launch();
  assert.equal(fixture.requests.length,preflight);
  for(const name of ['before','after','user','legacy','command']) {
    const sessionId=ids[name];
    const s=await state(sessionId);
    assert.equal(s.status,'interrupted');
    const args={sessionId,runId:s.runId,...model};
    const before=fixture.requests.length;
    if (['user','legacy','command'].includes(name)) {
      await assert.rejects(()=>api('resumeInterrupted',args),{user:/状态与记录不符/,legacy:/缺少单次写入记录/,command:/命令结果不明/}[name]);
      assert.equal((await state(sessionId)).runId,s.runId);
      assert.equal(fixture.requests.length,before);
      assert.equal(await contents(name),name==='user'?'user-owned':original);
      results.paused.push(name); continue;
    }
    if(name==='before') {
      assert.equal(s.goal.status,'paused'); assert.equal(s.goal.activeMs,74123);
      fixture.queue.push({tool:{name:'update_goal',args:{status:'complete',reason:'Verified expected terminal fixture state'}}});
    }
    fixture.queue.push({text:'checked'});
    const resume=()=>name==='before'?api('controlGoal',{sessionId,goalId:s.goal.id,action:'resume',...model}):api('resumeInterrupted',args);
    const clicks=await Promise.allSettled([resume(),api('resumeInterrupted',args)]);
    assert.equal(clicks.filter(x=>x.status==='fulfilled').length,1,JSON.stringify(clicks));
    assert.match(String(clicks.find(x=>x.status==='rejected').reason),/正在保存文件修改记录|请等待当前运行结束|已有任务运行中|中断已失效/);
    const next=await settle(sessionId);
    assert.equal(next.runs.at(-1).resumedFrom,s.runId);
    assert.deepEqual(next.runs.at(-1).repairedWrites,name==='before'?[name+'.txt']:[]);
    assert.equal(next.runs.at(-1).toolAllowance,99);
    assert.equal(next.runs.at(-1).agentMode,name==='after'?'off':'auto');
    if(name==='before') {
      const finished=await waitFor(async()=>{const current=await state(sessionId);return current.goal.status==='complete' && current;},'goal persisted');
      assert(finished.goal.activeMs>=74123);
    }
    assert.equal(fixture.requests.length,before+(name==='before'?2:1));
    assert.equal(await contents(name),expected);
    await undo(sessionId,name+'.txt'); assert.equal(await contents(name),original);
    results.recovered.push(name);
  }
  const budgetState=await state(budgetSession.id);
  assert.equal(budgetState.status,'interrupted');
  assert.equal(budgetState.runs.at(-1).childToolCalls,4);
  const checkpoint=fixture.requests.length;
  await assert.rejects(()=>api('resumeInterrupted',{...receipt,...model,agentMode:'ultra'}));
  assert.equal(fixture.requests.length,checkpoint);
  fixture.queue.push({text:'continue with the remaining allowance'});
  await api('resumeInterrupted',{...receipt,...model});
  const resumedBudget=(await settle(budgetSession.id)).runs.at(-1);
  assert.equal(resumedBudget.agentMode,'auto');
  assert.equal(resumedBudget.toolAllowance,5);
  assert.equal(resumedBudget.childToolCalls,0);
  assert.equal(fixture.requests.length,checkpoint+1);
  results.scheduling={live:'ultra',legacy:'off',allowance:12,parent:3,child:4,remaining:resumedBudget.toolAllowance};
  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(fixture.errors,[]);
  const report={...results,recoverableTotal:3,pauseTotal:3};
  await fs.writeFile(path.join(home,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report),home);
} finally {
  release?.(); fixture.close(); if(app) await app.close().catch(()=>{});
}
