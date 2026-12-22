import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Tiny synthetic cases exercise the real adapter, without Docker, network, pyarrow or swebench.
const cwd = fileURLToPath(new URL('../public/', import.meta.url));
const row = { instance_id: 'fixture-1', patch: 'fixture patch\n', FAIL_TO_PASS: ['target'], PASS_TO_PASS: ['regression'] };
function call(expression, args) {
  const program = [
    'import json, sys, multilingual',
    'args = json.load(sys.stdin)',
    'try:',
    '    result = multilingual.' + expression + '(*args)',
    'except (ValueError, KeyError):',
    '    result = {"rejected": True}',
    'print(json.dumps(result))',
  ].join('\n');
  return JSON.parse(execFileSync(process.env.PYTHON || 'python', ['-B', '-c', program],
    { cwd, input: JSON.stringify(args), encoding: 'utf8', timeout: 15000 }));
}

function report(gold) {
  return { [row.instance_id]: {
    infra_failure: false, resolved: gold, patch_successfully_applied: true,
    tests_status: {
      FAIL_TO_PASS: { success: gold ? ['target'] : [], failure: gold ? [] : ['target'] },
      PASS_TO_PASS: { success: ['regression'], failure: [] },
    },
  } };
}

test('public controls run original with skip_patch and pass the exact gold patch only to the positive control', () => {
  const base = call('arguments', [row, 'original', 'run']);
  const gold = call('arguments', [row, 'gold', 'run']);
  assert.deepEqual(base.instances, [row]);
  assert.deepEqual(gold.instances, base.instances);
  assert.equal(base.skip_patch, true);
  assert.equal(base.predictions[row.instance_id].model_patch, '');
  assert.equal(gold.skip_patch, false);
  assert.equal(gold.predictions[row.instance_id].model_patch, row.patch);
  assert.equal(call('arguments', [row, 'unknown', 'run']).rejected, true);
});

test('both controls require complete matching resolution and regression evidence', () => {
  for (const gold of [false, true]) {
    const arm = gold ? 'gold' : 'original';
    const parsed = call('check_report', [row, arm, report(gold)]);
    assert.deepEqual(parsed, { id: row.instance_id, arm, resolved: gold, FAIL_TO_PASS: 1, PASS_TO_PASS: 1 });
    assert.equal(call('check_report', [row, arm, report(!gold)]).rejected, true);
  }
});

test('missing reports, infrastructure failures and partial tests cannot count as controls', () => {
  assert.equal(call('check_report', [row, 'original', {}]).rejected, true);
  for (const mutate of [
    detail => { detail.infra_failure = true; },
    detail => { detail.patch_successfully_applied = false; },
    detail => { detail.tests_status.FAIL_TO_PASS.failure = []; },
    detail => { detail.tests_status.PASS_TO_PASS.success = ['wrong test']; },
    detail => { detail.tests_status.PASS_TO_PASS.failure = ['extra failure']; },
  ]) {
    const malformed = report(false);
    mutate(malformed[row.instance_id]);
    assert.equal(call('check_report', [row, 'original', malformed]).rejected, true);
  }
});
