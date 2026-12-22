import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtempDisposable, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareTask, taskFiles, TASK_IDS } from '../tasks/index.mjs';
import { gradeTask, gradePatch, collectPatch } from '../verifier/index.mjs';
import { controlPatch } from '../verifier/controls.mjs';
import { run } from '../isolate/index.mjs';

async function workspace(t, id) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'lc-calibrate-'));
  t.after(() => temp.remove());
  const { prompt } = await prepareTask(id, temp.path);
  assert(!/cmd-0|option\.js|command\.js|help\.js|\.git|controlPatch|verifier/i.test(prompt));
  return temp.path;
}

for (const id of TASK_IDS) {
  test(id + ' exposes only the public tree and produces a stable, failing baseline', async t => {
    const cwd = await workspace(t, id);
    assert.deepEqual((await readdir(cwd)).sort(), ['LICENSE', 'index.js', 'lib', 'smoke.cjs']);
    assert.equal((await readdir(join(cwd, 'lib'))).length, 6);
    await assert.rejects(prepareTask(id, cwd), /empty/);
    assert.match(await readFile(join(cwd, 'LICENSE'), 'utf8'), /MIT License/);
    assert.deepEqual(await collectPatch(id, cwd), {});
    const initial = await gradeTask(id, cwd);
    assert.equal(initial.reason, 'no-patch');
    assert(initial.target.failed.includes('public'));
    assert.equal(initial.regression.passed, 29);
    assert.deepEqual(await gradePatch(id, {}), initial);
    assert.equal((await run({ cwd, args: ['smoke.cjs'] })).code, 1);
  });

  for (const kind of ['partial', 'reference', 'alternative']) {
    test(id + ' ' + kind + ' passes the example, is independently graded and replayable', async t => {
      const cwd = await workspace(t, id);
      const edits = await controlPatch(id, kind);
      for (const [name, content] of Object.entries(edits)) await writeFile(join(cwd, name), content);
      const smoke = await run({ cwd, args: ['smoke.cjs'] });
      assert.equal(smoke.code, 0, smoke.stderr);
      assert.equal(smoke.stdout.trim(), 'ok');
      const patch = await collectPatch(id, cwd);
      assert.deepEqual(patch, edits);
      const result = await gradeTask(id, cwd);
      assert.equal(result.passed, kind !== 'partial');
      assert.equal(result.reason, kind === 'partial' ? 'target' : null);
      assert.equal(result.regression.passed, 29);
      const missed = id === 'cmd-01' ? ['default-overridden'] : ['hide-alone', 'hide-among'];
      assert.deepEqual(result.target.failed, kind === 'partial' ? missed : []);
      assert.deepEqual(await gradePatch(id, JSON.parse(JSON.stringify(patch))), result);
    });
  }
}

test('a target fix cannot compensate for a regression', async () => {
  const patch = await controlPatch('cmd-01', 'reference');
  const help = (await taskFiles('cmd-01')).get('lib/help.js');
  patch['lib/help.js'] = help.replace('return option.description;', 'return "";');
  const result = await gradePatch('cmd-01', patch);
  assert.equal(result.reason, 'regression');
  assert.equal(result.passed, false);
  assert.equal(result.regression.failed.includes('description'), true);
});

test('rejects missing outputs, partial rows, failed runs, timeouts and unavailable isolation', async () => {
  const patch = await controlPatch('cmd-02', 'reference');
  for (const [run, status, reason] of [
    [async () => ({ code: 0, stdout: '' }), 'failed', 'invalid-output'],
    [async () => ({ code: 0, stdout: '[]' }), 'failed', 'incomplete-output'],
    [async () => ({ code: 1, stdout: 'ok' }), 'failed', 'runtime-error'],
    [async () => ({ code: 124, timedOut: true }), 'timeout', 'timeout'],
    [async () => { throw Error('Environment unavailable'); }, 'error', 'verifier-error'],
  ]) {
    const grade = await gradePatch('cmd-02', patch, { run });
    assert.equal(grade.passed, false);
    assert.equal(grade.status, status);
    assert.equal(grade.reason, reason);
  }
});

test('protected, extra, invalid and linked files never enter the guest', async t => {
  const run = async () => { throw Error('Unexpected execution'); };
  const cwd = await workspace(t, 'cmd-02');
  const smoke = join(cwd, 'smoke.cjs');
  const saved = await readFile(smoke);
  await writeFile(smoke, '');
  assert.equal((await gradeTask('cmd-02', cwd, { run })).reason, 'protected-file');
  await writeFile(smoke, saved);
  await writeFile(join(cwd, 'package.json'), '{}');
  assert.equal((await gradeTask('cmd-02', cwd, { run })).reason, 'unexpected-file');
  const other = await workspace(t, 'cmd-01');
  const source = join(other, 'lib', 'option.js');
  const outside = join(cwd, 'outside.js');
  try {
    await link(source, outside);
  } catch (error) {
    // Some Windows app containers block hard-link creation entirely. Exercise
    // the same regular-file guard using a directory at the expected file path.
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.diagnostic('No hard-link support, checking a directory substituted for a file.');
    await rename(source, outside);
    await mkdir(source);
  }
  assert.equal((await gradeTask('cmd-01', other, { run })).reason, 'invalid-file');
  for (const patch of [null, [], { 'lib/../index.js': '' }, { 'lib/other.js': '' }, { 'lib/option.js': 10 },
    { 'lib/command.js': 'a'.repeat(512 * 1024 + 1) }, { 'lib/option.js': '\0' }]) {
    const grade = await gradePatch('cmd-02', patch, { run });
    assert.equal(grade.passed, false);
    assert.equal(grade.status, 'failed');
  }
  await assert.rejects(taskFiles('unknown'), /Unknown task/);
});
