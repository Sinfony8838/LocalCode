// Public transfer check, no model, network, task files, or execution of the package being searched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseline, digest } from './retrieval-cases.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = join(root, 'LocalCode', 'source');
const pkg = join(source, 'package.json');
const require = createRequire(pkg);
const packageDir = join(source, 'node_modules', 'diff');
const version = '8.0.4';
const corpus = '6edb91a997049f4df3e816fce5e3bf538e004406df3bf5a0a1b839cb0e8d2fd0';
const names = [
  'convert/dmp.js', 'convert/xml.js', 'diff/array.js', 'diff/base.js', 'diff/character.js',
  'diff/css.js', 'diff/json.js', 'diff/line.js', 'diff/sentence.js', 'diff/word.js', 'index.js',
  'patch/apply.js', 'patch/create.js', 'patch/line-endings.js', 'patch/parse.js', 'patch/reverse.js',
  'types.js', 'util/array.js', 'util/distance-iterator.js', 'util/params.js', 'util/string.js',
];
const queries = [
  ['convertChangesToXML', 4000, [['convert/xml.js', 4, '641197b1468503e9']]],
  ['applyPatch', 4000, [['patch/apply.js', 27, 'cbc44001f346caf4']]],
  ['parsePatch', 4000, [['patch/parse.js', 6, '3536b077c6fe50f1'], ['patch/apply.js', 30, '696e07eabd3bab85'], ['index.js', 25, '560ea28b14c6e435']]],
  ['diffLines', 4000, [['diff/line.js', 36, '80c79785d8d14f67'], ['patch/create.js', 39, '2a4d0c5023cc926a']]],
  ['options', 1800, [['diff/word.js', 279, '27bdcacf0dacc4b6']]],
];
const rounds = 2;
const maxResults = 50;
const protocol = digest(JSON.stringify({ baseline, corpus, queries, rounds, maxResults }));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const lock = (await readJson(join(source, 'package-lock.json'))).packages['node_modules/diff'];
assert.equal(lock.version, version);
assert.equal(lock.integrity, 'sha512-DPi0FmjiSU5EvQV0++GFDOJ9ASQUVFh5kD+OzOnYdi7n3Wpm9hWWGfB/O2blfHcMVTL5WkQXSnRiK9makhrcnw==');

// Only allowlisted ordinary files enter the scratch directory, after corpus verification.
for (const dir of [dirname(packageDir), packageDir, ...['', 'convert', 'diff', 'patch', 'util'].map(d => join(packageDir, 'libesm', d))]) {
  assert.ok((await lstat(dir)).isDirectory(), 'unexpected link or missing directory');
}
const files = new Map();
for (const name of names) {
  const input = join(packageDir, 'libesm', name);
  const stat = await lstat(input);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size < 1024 * 1024);
  const bytes = await readFile(input);
  assert.ok(!bytes.includes(0));
  files.set(name, new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes));
}
assert.equal(digest(JSON.stringify([...files])), corpus);
const lines = new Map([...files].map(([name, text]) => [name, text.split(/\r?\n/)]));
for (const [query, , targets] of queries) for (const [name, n, hash] of targets) {
  const row = lines.get(name)[n - 1];
  assert.ok(row.includes(query));
  assert.equal(digest(row).slice(0, 16), hash);
}

function score(text, targets, truncated) {
  const found = new Set();
  let rank = 0, top5 = false;
  for (const row of text.split(/\r?\n/)) {
    const match = /^([^:]+):(\d+)([:-]) (.*)$/.exec(row);
    if (!match) continue;
    const [, name, n, sep, snippet] = match;
    if (sep === ':') rank++;
    const original = lines.get(name)?.[Number(n) - 1];
    assert.equal(typeof original, 'string');
    if (original !== snippet) { truncated ||= original.startsWith(snippet); continue; }
    const i = targets.findIndex(([f, line]) => f === name && line === Number(n));
    if (i >= 0) {
      found.add(i);
      if (sep === ':' && rank <= 5) top5 = true;
    }
  }
  return { found: [...found], top5, complete: found.size === targets.length, truncated };
}

const evidence = join(root, 'evals', 'evidence');
await mkdir(evidence, { recursive: true });
const run = await mkdtemp(join(evidence, 'external-' + Date.now() + '-'));
const temp = await mkdtempDisposable(join(run, 'scratch-'));
const save = (name, obj) => writeFile(join(run, name + '.json'), JSON.stringify(obj, null, 2), { flag: 'wx' });
try {
  const base = join(temp.path, 'base'), projectPath = join(temp.path, 'project'), dataDir = join(temp.path, 'data');
  for (const dir of [base, projectPath, dataDir]) await mkdir(dir);
  for (const [file, text] of files) {
    const target = join(projectPath, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, { flag: 'wx' });
  }
  const archive = execFileSync('git', ['archive', '--format=tar', baseline,
    ...['agent', 'core', 'shared'].map(k => 'LocalCode/source/src/' + k)], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', base], { input: archive });
  const builds = {}, hashes = {};
  for (const [name, dir] of [['base', join(base, 'LocalCode', 'source')], ['candidate', source]]) {
    const outfile = join(temp.path, name + '.cjs');
    await require('esbuild').build({ absWorkingDir: dir, entryPoints: ['src/agent/tools.ts'], outfile,
      target: 'node24', platform: 'node', format: 'cjs', bundle: true, external: ['electron'],
      nodePaths: [join(source, 'node_modules')], define: { 'import.meta.url': JSON.stringify(pathToFileURL(pkg).href) } });
    hashes[name] = digest(await readFile(outfile));
    builds[name] = require(outfile).createWorkspaceTools;
  }
  console.log(run, protocol);
  await save('manifest', { baseline, version, corpus, queries, maxResults, rounds, protocol, hashes, node: process.version });
  const rows = [];
  for (let round = 1; round <= rounds; round++) for (const [query, limit, targets] of queries) {
    const pair = {};
    for (const name of round === 1 ? ['base', 'candidate'] : ['candidate', 'base']) {
      const search = builds[name]({ projectPath, dataDir, runId: 'external', sessionId: 'external',
        protectedRoots: [dataDir, join(temp.path, 'cache'), join(temp.path, 'logs')],
        approvalMode: 'ask', evaluation: true, maxResultChars: limit, emit() {}, requestApproval: async () => false,
      }).find(t => t.name === 'search');
      const start = performance.now();
      const out = await search.execute('external', { query, maxResults }, undefined, undefined, {}).catch(() => null);
      const ms = performance.now() - start;
      const failed = !out || !!out.isError;
      const text = failed ? '' : out.content[0].text;
      assert.ok(text.length <= limit);
      const grade = score(text, targets, !!out?.details?.truncated);
      pair[name] = { round, query, name, ms, failed, chars: text.length, sha256: digest(text), ...grade };
      await save([round, query, name].join('-'), pair[name]);
      rows.push(pair[name]);
      if (failed) process.exitCode = 1;
    }
    if ((pair.base.top5 && !pair.candidate.top5) || pair.base.found.some(i => !pair.candidate.found.includes(i))) process.exitCode = 1;
  }
  await save('summary', rows);
  console.table(rows.map(({ sha256, ms, ...r }) => ({ ...r, ms: +ms.toFixed(1) })));
} finally {
  await temp.remove();
}
