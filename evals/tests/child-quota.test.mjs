import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { childQuotaProbe, quotaCases, quotaProblems } from '../runner/child-quota-probe.mjs';
import { inspectLog } from '../runner/run-health.mjs';
import { suite } from '../tasks/suite.mjs';

for (const {mode,count,omit} of quotaCases) {
  const title = omit ? 'missing usage stops the parent and retains the hold'
    : count===6 ? 'all six reads complete and parent writes'
    : 'seventh child read denied, parent continues within the same quota';
  test(mode+' / '+title, async t => {
    const dir = await mkdtempDisposable(join(await realpath(tmpdir()),'lc-quota-'));
    t.after(()=>dir.remove());
    const data = await childQuotaProbe(dir.path,count,omit,mode);
    assert.deepEqual(quotaProblems(data),[],JSON.stringify(data.metrics));
    const rows = await readFile(join(dir.path,'requests.json'),'utf8').then(JSON.parse);
    assert.equal(rows.filter(r=>r.charged===null).length,omit ? 1 : 0);
    assert.equal(rows.length,data.report.requests);
    // Compare the actual on-disk engine log with the independent gateway and
    // worker controls. The gateway calls a missing receipt a budget stop,
    // while the engine records a failed run.
    const health = await inspectLog(join(dir.path,'data','logs','agent-'+data.report.runId+'.jsonl'));
    assert.equal(health.status,omit ? 'failed' : 'completed');
    assert.equal(health.mode,mode);
    assert.equal(health.children.system,mode==='ultra' ? 2 : 1);
    assert.equal(health.children.verified,data.metrics.verified);
    assert.equal(health.children.toolBudget,count===7 ? 1 : 0);
    assert.equal(health.tools.child,data.report.childTools);
    assert.equal(health.alerts.usageMissing,rows.filter(row=>row.charged===null).length);
    assert.equal(health.alerts.suspectLocalAbort,0);
    assert.equal(health.findings.includes('usage_alert'),omit);
    assert.equal(health.findings.includes('tool_budget'),count===7);
    const patch = await readFile(join(dir.path,'patch.json'),'utf8').then(JSON.parse);
    assert.deepEqual(patch,omit ? {} : (await suite('queue-01')).control('reference'));
    const events = data.report.trace;
    if (omit) {
      const index = events.findIndex(e=>e.type==='usage_missing');
      assert.ok(index>=0);
      assert.ok(!events.slice(index).some(e=>['request_start','explore_request_start','tool_start'].includes(e.type)));
    } else {
      const writes = events.filter(e=>e.type==='tool_start' && e.toolName==='write_file');
      assert.equal(writes.length,2);
      assert.ok(writes.every(e=>e.actor==='parent'));
      assert.ok(events.indexOf(writes[0])>events.findLastIndex(e=>e.type==='delegation_end'));
      const childReads = events.filter(e=>e.type==='tool_start' && e.actor==='child');
      assert.ok(childReads.every(e=>e.toolName==='read_file'));
      assert.equal(new Set(childReads.map(e=>e.delegationId)).size,mode==='ultra' ? 2 : 1);
      if (mode==='ultra' && count===7) {
        const denied = events.find(e=>e.type==='tool_rejected');
        const sibling = events.find(e=>e.type==='delegation_end' && e.delegationId!==denied.delegationId);
        assert.equal(sibling.reason,'verified');
        assert.equal(sibling.verifiedCount,1);
        assert.equal(data.metrics.delivered,1,'parent received the verified sibling citation before writing');
      }
    }
  });
}
