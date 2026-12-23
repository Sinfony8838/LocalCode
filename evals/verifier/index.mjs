import { isDeepStrictEqual } from 'node:util';
import { lstat, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runIsolated } from '../isolate/index.mjs';
import { prepareTask, taskFiles as pilotFiles, TASK_VERSION } from '../tasks/index.mjs';
import { probe, regression, targets } from './cases.mjs';

export const VERIFIER_VERSION = 'commander-grader-1';
const maxBytes = 512 * 1024;
export class InvalidPatch extends Error {}
const failure = (status, reason) => ({
  version: VERIFIER_VERSION, taskVersion: TASK_VERSION, passed: false, status, reason,
});

// Only flat, regular files at known paths. Never copy a candidate directory
// recursively or load its package metadata, dependencies or test entry point.
export async function collectPatch(taskId, workDir) {
  return collectFiles(await pilotFiles(taskId), workDir);
}

export async function collectFiles(base, workDir) {
  const patch = {};
  for (const prefix of ['', 'lib/']) {
    const dir = join(workDir, prefix);
    if (!(await lstat(dir)).isDirectory()) throw new InvalidPatch('invalid-directory');
    const names = await readdir(dir);
    if (!prefix && !names.includes('lib')) throw new InvalidPatch('missing-lib');
    for (const leaf of names) {
      if (!prefix && leaf === 'lib') continue;
      const name = prefix + leaf;
      if (!base.has(name)) throw new InvalidPatch('unexpected-file');
      const detail = await lstat(join(dir, leaf));
      if (!detail.isFile() || detail.nlink !== 1 || detail.size > maxBytes) throw new InvalidPatch('invalid-file');
      const bytes = await readFile(join(dir, leaf));
      const value = bytes.toString('utf8');
      if (!bytes.equals(Buffer.from(value))) throw new InvalidPatch('bad-encoding');
      if (value !== base.get(name)) {
        if (!prefix) throw new InvalidPatch('protected-file');
        patch[name] = value;
      }
      base.delete(name);
    }
  }
  if (base.size) throw new InvalidPatch('missing-file');
  return patch;
}

async function check(run, cwd, cases, suite) {
  const statements = cases.map(([, expression]) => '() => (' + expression + ')');
  const script = suite.probe + '\nconst tests = [' + statements.join(',\n') + `];
    const actual = tests.map(test => {
      try { return { value: test() }; } catch { return { threw: true }; }
    });
    console.log(JSON.stringify(actual));`;
  const result = await run({ cwd, files: suite.modules, args: ['-e', script], timeoutMs: 5000 });
  if (result.timedOut || result.code === 124) return failure('timeout', 'timeout');
  if (result.code !== 0) return failure('failed', 'runtime-error');
  let rows;
  try { rows = JSON.parse(result.stdout); } catch { return failure('failed', 'invalid-output'); }
  if (!Array.isArray(rows) || rows.length !== cases.length) return failure('failed', 'incomplete-output');
  const failed = cases.flatMap(([name,, expected], index) =>
    isDeepStrictEqual(rows[index], { value: expected }) ? [] : [name]);
  return { total: cases.length, passed: cases.length - failed.length, failed };
}

export async function evaluate(suite, patch, run = runIsolated) {
  const base = suite.base;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return failure('failed', 'invalid-patch');
  const edits = Object.entries(patch);
  let changed = false;
  for (const [name, content] of edits) {
    if (!base.has(name) || !name.startsWith('lib/')) return failure('failed', 'protected-file');
    if (typeof content !== 'string' || Buffer.byteLength(content) > maxBytes || content.includes('\0') ||
        !content.isWellFormed()) return failure('failed', 'invalid-content');
    if (content !== base.get(name)) changed = true;
  }

  const temp = await mkdtempDisposable(join(tmpdir(), 'lc-verify-'));
  try {
    await suite.prepare(temp.path);
    for (const [name, content] of edits) await writeFile(join(temp.path, name), content);
    const target = await check(run, temp.path, suite.targets, suite);
    if (target.status) return target;
    const original = await check(run, temp.path, suite.regression, suite);
    if (original.status) return original;
    const reason = !changed ? 'no-patch' : target.failed.length ? 'target' : original.failed.length ? 'regression' : null;
    return {
      version: VERIFIER_VERSION, taskVersion: TASK_VERSION,
      passed: reason === null, status: reason ? 'failed' : 'passed', reason,
      target, regression: original,
    };
  } finally {
    await temp.remove();
  }
}

// The runner is a trusted dependency, never read it from the candidate.
export async function gradePatch(taskId, patch, { run = runIsolated } = {}) {
  try {
    return await evaluate({ base: await pilotFiles(taskId), prepare: dir => prepareTask(taskId, dir),
      targets: targets[taskId], regression, probe }, patch, run);
  } catch {
    return failure('error', 'verifier-error');
  }
}

export async function gradeTask(taskId, workDir, options = {}) {
  try {
    return await gradePatch(taskId, await collectPatch(taskId, workDir), options);
  } catch (error) {
    return error instanceof InvalidPatch ? failure('failed', error.message) : failure('error', 'verifier-error');
  }
}
