import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedPlan, stopReason, planId, checkPlan } from '../runner/paired-live.mjs';
import { MODEL, MODEL_SNAPSHOT, UNIT } from '../runner/budget.mjs';

test('the paid plan is limited to two validation tasks, in opposite order across the five arms', async () => {
  const p = await pairedPlan();
  const clean = {...p,dirty:false};
  const id = planId(clean);
  assert.doesNotThrow(()=>checkPlan(clean,id));
  assert.throws(()=>checkPlan({...clean,worker:'changed'},id));
  assert.throws(()=>checkPlan({...clean,parallelToolCalls:true},id));
  assert.throws(()=>checkPlan({...clean,dirty:true},id));
  assert.throws(()=>checkPlan(clean,undefined));
  assert.deepEqual(p.tasks.map(t => [t.id,t.split]), [['queue-01','validation'],['queue-02','validation']]);
  assert.equal(p.batchCap,10);
  assert.equal(p.cap,1);
  assert.equal(p.matrix.length,10);
  assert.equal(new Set(p.matrix.map(c=>c.slot)).size,10);
  const arms = ['solo','gated','auto-serial','auto','ultra'];
  for (const [i,c] of p.matrix.entries()) {
    const index = Math.floor(i/2);
    assert.equal(c.arm,arms[i%2 ? 4-index : index]);
    assert.equal(c.task,p.tasks[i%2].id);
    assert.equal(c.agentMode,c.arm === 'ultra' ? 'ultra' : c.arm.startsWith('auto') ? 'auto' : undefined);
    assert.equal(c.serial,c.arm === 'auto-serial');
    assert.equal(c.policy,c.arm === 'solo' ? 'solo' : 'gated');
  }
});

const result = {requests:1,reservedCny:0.01,tools:1,policy:'gated',status:'completed',httpStatus:200,
  grade:{status:'failed'},trace:[{type:'capabilities',canDelegate:true}]};
const ledger = {committed:UNIT/100,rows:[{snapshot:MODEL,charged:UNIT/100}]};

test('a failed task can be recorded, but unresolved usage, configuration drift or outages stop the batch', () => {
  const reason = (r,b) => stopReason({...result,...r},{...ledger,...b},new Set());
  assert.equal(reason({status:'failed'}),null);
  assert.equal(reason({usageBlocked:true}),'unsettled');
  assert.equal(reason({}, {rows:[{charged:null}]}),'unsettled');
  assert.equal(reason({}, {committed:UNIT+1}),'ledger');
  assert.equal(reason({tools:37}),'controls');
  assert.equal(reason({policy:'solo'}),'controls');
  assert.equal(reason({status:'transport'}),'run-transport');
  assert.equal(reason({grade:{status:'timeout'}}),'grader');
  assert.equal(stopReason(result,ledger,new Set([MODEL_SNAPSHOT])),'model-drift');
});
