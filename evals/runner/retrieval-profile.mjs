// Run from LocalCode/source with Node 24. Requires local Git history, tar and installed dependencies.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseline, digest, files, protocol, queries, regressions, rounds, summarize } from './retrieval-cases.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = join(root, 'LocalCode', 'source');
const evidence = join(root, 'evals', 'evidence');
const require = createRequire(join(source, 'package.json'));
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 32 * 1024 * 1024 });

async function compile(dir, outfile) {
  const { build } = require('esbuild');
  await build({
    absWorkingDir: dir, entryPoints: ['src/agent/tools.ts'], platform: 'node', format: 'cjs',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(join(source, 'package.json')).href) },
    target: 'node24', outfile, nodePaths: [join(source, 'node_modules')], bundle: true, external: ['electron'],
  });
  return { tools: require(outfile).createWorkspaceTools, sha256: digest(await readFile(outfile)) };
}

async function measure(createTools, ctx, { id, args, limit }, round) {
  const search = createTools({ ...ctx, maxResultChars: limit }).find(t => t.name === 'search');
  assert.ok(search);
  const start = performance.now();
  const result = await search.execute('frozen', { ...args }, undefined, undefined, {}).catch(() => null);
  const ms = performance.now() - start;
  if (!result || result.isError) return { id, round, ms, failed: true };
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return { id, round, ms, failed: false, text: result.content[0].text, truncated: result.details.truncated };
}

async function collect(compare) {
  await mkdir(evidence, { recursive: true });
  const run = await mkdtemp(join(evidence, 'retrieval-' + Date.now() + '-'));
  console.log('Run:', run);
  const temp = await mkdtempDisposable(join(run, 'tmp-'));
  try {
    const base = join(temp.path, 'base');
    const projectPath = join(temp.path, 'project');
    const dataDir = join(temp.path, 'data');
    for (const dir of [base, projectPath, dataDir]) await mkdir(dir);
    const archive = git('archive', '--format=tar', baseline,
      ...['agent', 'core', 'shared'].map(name => 'LocalCode/source/src/' + name));
    execFileSync('tar', ['-xf', '-', '-C', base], { input: archive });
    const builds = { base: await compile(join(base, 'LocalCode', 'source'), join(temp.path, 'base.cjs')) };
    if (compare) builds.candidate = await compile(source, join(temp.path, 'candidate.cjs'));
    for (const [name, lines] of Object.entries(files)) {
      const target = join(projectPath, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, lines.join('\n') + '\n', { flag: 'wx' });
    }
    const ctx = { projectPath, dataDir, runId: 'retrieval', sessionId: 'retrieval', evaluation: true,
      protectedRoots: [dataDir, join(temp.path, 'cache'), join(temp.path, 'logs')],
      approvalMode: 'ask', emit() {}, requestApproval: async () => false };
    const data = {
      protocol, baseline, compare, head: git('rev-parse', 'HEAD').toString().trim(),
      node: process.version, platform: process.platform, arch: process.arch,
      lock: digest(await readFile(join(source, 'package-lock.json'))),
      builds: Object.fromEntries(Object.entries(builds).map(([k, v]) => [k, { sha256: v.sha256, samples: [] }])),
    };
    // Interleave whole pairs, swapping the first build on each repeat of the same query.
    for (let round = 1; round <= rounds; round++) {
      for (const query of queries) {
        const order = Object.keys(builds);
        if (round % 2 === 0) order.reverse();
        for (const name of order) {
          data.builds[name].samples.push(await measure(builds[name].tools, ctx, query, round));
        }
      }
    }
    await writeFile(join(run, 'samples.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    return run;
  } finally {
    await temp.remove();
  }
}

async function report(run, regrade = false) {
  const bytes = await readFile(join(run, 'samples.json'));
  const data = JSON.parse(bytes);
  assert.equal(data.protocol, protocol);
  assert.equal(data.baseline, baseline);
  assert.equal(typeof data.compare, 'boolean');
  assert.deepEqual(Object.keys(data.builds), data.compare ? ['base', 'candidate'] : ['base']);
  const summary = { protocol, samplesSha256: digest(bytes), builds: {} };
  for (const [name, { samples }] of Object.entries(data.builds)) {
    const rows = summarize(samples);
    summary.builds[name] = rows;
    console.log(name);
    console.table(rows.map(r => ({ ...r, medianMs: +r.medianMs.toFixed(1), p95Ms: +r.p95Ms.toFixed(1) })));
    if (rows.some(row => row.failed)) process.exitCode = 1;
  }
  const filename = join(run, 'summary.json');
  if (regrade) {
    assert.deepEqual(summary, JSON.parse(await readFile(filename, 'utf8')), 'samples or scores changed');
    console.log('Regrade matched.');
  } else {
    await writeFile(filename, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  }
  if (data.compare) {
    const losses = regressions(data.builds.base.samples, data.builds.candidate.samples);
    console.log('Paired losses:', losses);
    if (losses.length) process.exitCode = 1;
  }
}

const [mode, path, ...extra] = process.argv.slice(2);
if ((mode === '--compare' || mode === '--baseline') && !path && !extra.length) {
  await report(await collect(mode === '--compare'));
} else if (mode === '--regrade' && path && !extra.length) {
  await report(resolve(path), true);
} else {
  throw new Error('Expected --baseline, --compare or --regrade <run-dir>');
}
