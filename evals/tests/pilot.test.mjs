import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { Budget, cost, MODEL, MAX_OUTPUT, LIMIT } from '../runner/budget.mjs';
import { drive } from '../runner/drive.mjs';
import { openGateway } from '../runner/gateway.mjs';

async function temp(t) {
  // Register canonical paths, just like the desktop project picker.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-pilot-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
test('peak pricing and persistent holds for unknown use, restart, competing requests, duplicate receipts', async t => {
  const file = path.join(await temp(t),'budget.json');
  const a = new Budget(file);
  assert.equal(cost(500000,30000), 124000000);
  assert.equal(cost(1000,10,500),110000);
  const id = a.reserve(400000,MAX_OUTPUT);
  assert.ok(id);
  assert.equal(a.settle(id,null),false);
  const b = new Budget(file);
  assert.equal(b.committed, a.committed);
  const contenders = await Promise.all([1,2].map(async () => b.reserve(400000,MAX_OUTPUT)));
  assert.equal(contenders.filter(Boolean).length,1);
  assert.ok(b.settle(id, {prompt_tokens:300,completion_tokens:60}));
  assert.equal(b.settle(id, {prompt_tokens:100,completion_tokens:30}),false);
  assert.ok(b.committed < LIMIT);
  assert.throws(() => cost(1,3,2));
});
test('exhausted credit stops requests before the network', async t => {
  const ledger = new Budget(path.join(await temp(t),'ledger.json'));
  assert.ok(ledger.reserve(999960,1));
  let attempts = 0;
  const gateway = await openGateway(ledger, () => { attempts++; });
  t.after(() => gateway.close());
  const response = await fetch(gateway.url+'/chat/completions',{method:'POST',
    headers: {authorization:'Bearer '+gateway.token}, body:JSON.stringify({model:MODEL,messages:[],stream:true})});
  assert.equal(response.status,403);
  assert.equal(attempts,0);
});

test('reject conflicting strategy labels before opening a gateway or starting a worker', async () => {
  for (const [policy, agentMode] of [['solo', 'auto'], ['solo', 'ultra'], ['native', 'auto'], ['native', 'off']]) {
    await assert.rejects(drive({policy, agentMode, offline:true}), /Incompatible policy/);
  }
  await assert.rejects(drive({policy:'gated', agentMode:'high', offline:true}), /Invalid agent mode/);
});

function chunk(delta, reason) {
  return 'data: ' + JSON.stringify({id:'offline',object:'chat.completion.chunk',created:1,model:MODEL,
    choices:[{index:0,delta,finish_reason:reason}], ...(reason ? {usage:{prompt_tokens:500,completion_tokens:15}} : {})}) + '\n\n';
}
test('real worker, deterministic tool replay and isolated budget broker in all three arms', async t => {
  for (const policy of ['solo','native','gated']) {
    const dir = await temp(t);
    const root = path.join(dir,'repo');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root,'index.js'),'const x = 1;');
    const seen = [];
    const report = await drive({trialDir:dir, projectPath:root, policy, prompt:'修改 x 为 2。',timeout:60000,offline:true,
      send: async body => {
        const data = JSON.parse(body);
        assert.ok(!body.includes(path.basename(dir)));
        seen.push(data.tools.map(t => t.function.name));
        const delta = {role:'assistant',tool_calls:[{index:0,id:'call-read',type:'function',
          function:{name:'read_file',arguments:JSON.stringify({path:'index.js'})}},
          {index:1,id:'call-edit',type:'function',
          function:{name:'edit_file',arguments:JSON.stringify({path:'index.js',oldText:'x = 1',newText:'x = 2'})}}]};
        if (seen.length === 2) {
          assert.deepEqual(data.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['call-read','call-edit']);
        }
        const sse = seen.length === 1 ? chunk(delta,null)+chunk({},'tool_calls') :
          chunk({role:'assistant',content:'已修改。'},null)+chunk({},'stop');
        return new Response(sse+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      }});
    assert.equal(report.status,'completed',JSON.stringify(report));
    assert.equal(report.scheduling.serial,true);
    assert.equal(report.scheduling.gapMs,0);
    assert.equal(report.scheduling.grants,2);
    assert.equal(report.scheduling.peakInFlight,1);
    assert.equal(report.scheduling.overlapMs,0);
    assert.equal(report.input,1000);
    assert.equal(report.tools,2);
    assert.equal(await fs.readFile(path.join(root,'index.js'),'utf8'),'const x = 2;');
    assert.equal(seen[0].includes('explore_codebase'), policy !== 'solo');
    assert.ok(!seen[0].some(tool => ['web_fetch','powershell','load_skill'].includes(tool)));
    assert.ok(!JSON.stringify(report.trace).includes('index.js'));
  }
});
