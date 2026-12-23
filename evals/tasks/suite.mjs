import { createHash } from 'node:crypto';
import { mkdir, readdir, lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { upstreamFiles, UPSTREAM } from './index.mjs';
import { cli } from './cli.mjs';
import { ledger } from './ledger.mjs';
import { queue } from './queue.mjs';
import { dispatch } from './dispatch.mjs';
import { probe, regression } from '../verifier/cases.mjs';
import { collectFiles, evaluate } from '../verifier/index.mjs';

export const VERSION = 'engineering-1';
export const VERIFIER = 'engineering-grader-1';
const specs = [...cli.map(item => ({ ...item, split:'development', regression, probe })), ...ledger, ...queue, ...dispatch];
export const catalog = specs.map(({ id, split, tags }) => ({ id, split, tags,
  upstream:id.startsWith('cli-') ? UPSTREAM.commit : VERSION }));
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function suite(id) {
  const spec = specs.find(item => item.id === id);
  if (!spec) throw Error('Unknown engineering task');
  const original = spec.files ? new Map(Object.entries(spec.files)) : await upstreamFiles();
  const prompt = spec.prompt + ' 仅修改 lib 下已有的 JS 文件，不新增依赖。入口为 index.js，公开示例见 smoke.cjs。请直接修复并简述依据，独立测试由外部运行。';
  const [, example, expected] = spec.checks[0];
  const smoke = spec.probe + '\nconst actual = (' + example + ');\nif (JSON.stringify(actual) !== ' +
    JSON.stringify(JSON.stringify(expected)) + ') throw Error("Public example failed");\nconsole.log("ok");\n';

  // Build each variant from the same pristine source, never by patching the
  // preceding variant. Only the defective tree is materialized for the worker.
  function render(column) {
    const files = new Map(original);
    for (const change of spec.changes) {
      const [name, needle] = change;
      if (files.get(name).split(needle).length !== 2 || typeof change[column] !== 'string') {
        throw Error('Ambiguous fixture edit: ' + id + '/' + name);
      }
      files.set(name, files.get(name).replace(needle, () => change[column]));
    }
    files.set('smoke.cjs', smoke);
    return files;
  }
  const base = render(2);
  const modules = [...base.keys()].filter(name => name.endsWith('.js'));
  const revision = hash(JSON.stringify([VERSION, prompt, [...base]]));
  const rubric = hash(JSON.stringify([VERIFIER, spec.probe, spec.checks, spec.regression]));
  async function prepare(dir) {
    await mkdir(dir,{recursive:true});
    if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw Error('Expected empty directory');
    await mkdir(join(dir,'lib'));
    for (const [file, content] of base) await writeFile(join(dir,file),content,{flag:'wx'});
    return prompt;
  }
  const definition = { base, modules, prepare, probe:spec.probe, targets:spec.checks, regression:spec.regression };
  return {
    id, revision, rubric, prompt, modules, prepare, targetCount:spec.checks.length, regressionCount:spec.regression.length,
    collect: dir => collectFiles(new Map(base), dir),
    control(kind) {
      const column = ['initial','partial','reference','alternate'].indexOf(kind);
      if (column < 0) throw Error('Unknown control');
      return Object.fromEntries([...render(column+2)].filter(([name,content]) => content !== base.get(name)));
    },
    async grade(patch, run) {
      let grade;
      try { grade = await evaluate(definition,patch,run); }
      catch { grade = { passed:false, status:'error', reason:'verifier-error' }; }
      return { ...grade, version:VERIFIER, taskVersion:VERSION, revision, rubric };
    },
  };
}
