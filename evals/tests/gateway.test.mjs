import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Budget, MODEL, MODEL_SNAPSHOT, UNIT, cost } from '../runner/budget.mjs';
import { openGateway, preflight, deepseekRequest } from '../runner/gateway.mjs';
import { run } from '../isolate/index.mjs';
import { prepareTask } from '../tasks/index.mjs';

async function temp(t) {
  const dir = await mkdtempDisposable(path.join(tmpdir(), 'lc-gateway-'));
  t.after(() => dir.remove());
  return dir.path;
}
test('official API path and identity, no silent model fallback or redirected credentials', async t => {
  const original = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (original == null) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = original;
  });
  const requests = [];
  let id = 'another-model';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(url);
    assert.equal(init.headers.Authorization,'Bearer offline-fixture');
    assert.equal(init.redirect,'error');
    return Response.json({data:[{id}]});
  });
  delete process.env.DEEPSEEK_API_KEY;
  await assert.rejects(preflight(), /DEEPSEEK_API_KEY/);
  process.env.DEEPSEEK_API_KEY = 'offline-fixture';
  await assert.rejects(preflight(), /unavailable/);
  assert.equal(MODEL,'deepseek-flash');
  id = MODEL;
  await preflight();
  await deepseekRequest('{}', AbortSignal.timeout(1000));
  assert.deepEqual(requests,['https://api.deepseek.com/models','https://api.deepseek.com/models',
    'https://api.deepseek.com/chat/completions']);
});

async function broker(t, send, options) {
  const ledger = new Budget(path.join(await temp(t),'requests.json'));
  const gw = await openGateway(ledger, send, [], options);
  t.after(() => gw.close());
  const post = (key = gw.token, model = MODEL) => fetch(gw.url+'/chat/completions',{
    method:'POST',headers:{authorization:'Bearer '+key},
    body:JSON.stringify({model,stream:true,messages:[{role:'user',content:'offline'}],max_tokens:999999})
  });
  return {post, ledger, gw};
}
test('a one-yuan ledger reserves concurrent siblings before I/O and holds missing receipts', async t => {
  const file = path.join(await temp(t),'requests.json');
  const ledger = new Budget(file, UNIT);
  const first = ledger.reserve(250000, 4096);
  assert.ok(first);
  assert.equal(ledger.reserve(250000, 4096), null);
  assert.equal(ledger.settle(first, null), false);
  assert.equal(new Budget(file, UNIT).reserve(250000,4096), null);
  assert.equal(ledger.settle(first, {prompt_tokens:30, completion_tokens:10},MODEL_SNAPSHOT),true);
  assert.ok(ledger.reserve(250000,4096));
  assert.throws(()=>new Budget(file, UNIT*3));
});
test('paired receipts bind the reported model, stop on drift and never pass through unknown provider strings', async t => {
  let calls=0;
  const {post,ledger,gw}=await broker(t,async body=>{
    assert.equal(JSON.parse(body).parallel_tool_calls,false);
    const model=++calls===1?MODEL_SNAPSHOT:'unexpected-name';
    const frame={model,usage:{prompt_tokens:500,completion_tokens:100}};
    return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n');
  },{verifyModel:true, requireUsage:true});
  await (await post()).text();
  assert.equal(ledger.rows[0].snapshot,MODEL_SNAPSHOT);
  await (await post()).text();
  assert.equal(ledger.rows[1].snapshot,'unknown');
  assert.equal(gw.state.stop,'provider_changed');
  assert.equal((await post()).status,403);
  assert.equal(calls,2);
});
test('retry, cache-aware settlement, usage-less and length-limited responses share the ledger', async t => {
  let attempts = 0;
  const {post,ledger,gw} = await broker(t, async body => {
    const req = JSON.parse(body);
    assert.equal(req.max_tokens,4096);
    assert.equal(req.thinking.type,'disabled');
    assert.ok(req.stream_options.include_usage);
    if (++attempts === 1) return new Response(null,{status:429});
    const frame = {choices:[{finish_reason:attempts===2?'length':'stop'}]};
    if (attempts===2) frame.usage = {prompt_tokens:120,prompt_cache_hit_tokens:50,
      prompt_cache_miss_tokens:70,completion_tokens:90};
    return new Response('data: '+JSON.stringify(frame)+'\r\n\r\ndata: [DONE]\r\n\r\n');
  });
  assert.equal((await post('other')).status,403);
  assert.equal(ledger.rows.length,0);
  assert.equal((await post()).status,429);
  await (await post()).text();
  await (await post()).text();
  const [retry,valid,absent] = ledger.rows;
  assert.equal(retry.charged,null);
  assert.equal(valid.charged,cost(120,90,50));
  assert.equal(absent.charged,null);
  assert.equal(ledger.committed,retry.reserved+valid.charged+absent.reserved);
  assert.equal(gw.state.truncated,1);
});
const receipt = 'data: {"usage":{"prompt_tokens":50,"completion_tokens":5},"choices":[]}\r\n\r\n';
for (const ending of ['data: [DONE]\n\n', 'data: [DONE]']) {
  test('dynamic trials retain missing receipts and deny further requests at ' + JSON.stringify(ending), async t => {
    const { post, ledger, gw } = await broker(t, async () => new Response(ending), { requireUsage: true });
    await (await post()).text();
    assert.equal(gw.state.usageBlocked, true);
    assert.equal(gw.state.stop, 'budget');
    assert.equal(ledger.rows[0].charged, null);
    assert.equal(ledger.committed, ledger.rows[0].reserved);
    assert.equal((await post()).status, 403);
    assert.equal(ledger.rows.length, 1);
  });
}
test('a dynamic sibling can settle its existing reservation after a missing receipt', async t => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let calls = 0;
  const { post, ledger, gw } = await broker(t, async () => {
    if (++calls === 1) { started.resolve(); return pending.promise; }
    return new Response('data: [DONE]\n\n');
  }, { requireUsage: true });
  const first = post();
  await started.promise;
  await (await post()).text();
  assert.equal((await post()).status, 403);
  pending.resolve(new Response(receipt + 'data: [DONE]\n\n'));
  await (await first).text();
  assert.equal(gw.state.usageBlocked, true);
  assert.equal(calls, 2);
  assert.deepEqual(ledger.rows.map(r => r.charged), [cost(50,5), null]);
});
test('dynamic 429 response cannot silently retry on an unsettled reservation', async t => {
  const { post, ledger, gw } = await broker(t, async () => new Response(null, { status: 429 }), { requireUsage: true });
  const result = await post();
  assert.equal(result.headers.get('x-should-retry'), 'false');
  assert.equal(gw.state.stop, 'provider_429');
  assert.equal((await post()).status, 403);
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0].charged, null);
});
for (const cleanupError of [false, true]) {
  test('settles at split DONE before SDK cancellation or HTTP EOF' +
    (cleanupError ? ' even when stream cleanup throws' : ''), async t => {
    let attempts = 0, cancelled = false;
    const {post,ledger,gw} = await broker(t, async (_, signal) => {
      if (++attempts > 1) return new Response(receipt + 'data: [DONE]\n\n');
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(receipt + 'data: [DO'));
          controller.enqueue(Buffer.from('NE]\r\n\r\n'));
          // HTTP stays open after SSE has ended, as it can on a real connection.
          signal.addEventListener('abort', () => controller.error(signal.reason), {once:true});
        },
        cancel() {
          cancelled = true;
          if (cleanupError) throw Error('late stream cleanup');
        }
      }));
    });
    const reader = (await post()).body.getReader();
    let body = '';
    while (!body.includes('[DONE]')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      body += Buffer.from(chunk.value).toString();
    }
    await reader.cancel(); // SDK consumes the terminator and closes immediately.
    assert.equal(ledger.rows[0].charged, cost(50,5));
    assert.equal(cancelled, true);
    assert.equal(gw.state.stop, null);
    const next = await post();
    assert.equal(next.status, 200);
    assert.match(await next.text(), /\[DONE\]/);
    assert.deepEqual(ledger.rows.map(r => r.charged), [cost(50,5), cost(50,5)]);
    assert.equal(gw.state.stop, null);
  });
}
test('upstream disconnect after a receipt but before DONE retains the hold and stops', async t => {
  const {post,ledger,gw} = await broker(t, async () => ({
    ok:true, status:200, body:(async function* () {
      yield Buffer.from(receipt);
      throw Error('connection terminated');
    })()
  }));
  await post().then(res=>res.text()).catch(()=>{});
  assert.equal(ledger.rows[0].charged,null);
  assert.equal(gw.state.stop,'transport');
  assert.equal((await post()).status,403);
  assert.equal(ledger.rows.length,1);
});
test('incomplete SSE keeps its reservation and stops subsequent requests', async t => {
  const {post,ledger,gw} = await broker(t, async () => new Response(
    'data: {"usage":{"prompt_tokens":50,"completion_tokens":5},"choices":[]}\n\n'));
  await post().then(res=>res.text()).catch(()=>{});
  assert.equal(ledger.rows[0].charged,null);
  assert.equal(gw.state.stop,'transport');
  assert.equal((await post()).status,403);
  assert.equal(ledger.rows.length,1);
});
test('candidate VM has no host filesystem, env, network or long-running loop', async t => {
  const cwd = await temp(t);
  await prepareTask('cmd-01', cwd);
  const result = await run({cwd,args:['-e', "console.log(typeof require('fs').readFileSync,typeof require('child_process').exec,typeof fetch,Object.keys(process.env).length)"]});
  assert.equal(result.stdout.trim(),'undefined undefined undefined 0');
  assert.equal((await run({cwd,args:['-e',"require('../verifier/cases.mjs')"]})).code,1);
  assert.ok((await run({cwd,args:['-e','while(true){}'],timeoutMs:300})).timedOut);
});
