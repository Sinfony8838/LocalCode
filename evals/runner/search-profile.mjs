// Optional local comparison. Requires Git history and tar, no API or user workspace.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = join(root, 'LocalCode', 'source');
const baseline = 'f9f917a1659c98b7b4778f7a1e54403559f28445';
const pkg = join(source, 'package.json');
const require = createRequire(pkg);
const { build } = require('esbuild');
const evidence = join(root, 'evals', 'evidence');
await mkdir(evidence, { recursive: true });
const temp = await mkdtempDisposable(join(evidence, 'search-'));
try {
  const base = join(temp.path, 'base');
  const projectPath = join(temp.path, 'project');
  const dataDir = join(temp.path, 'data');
  for (const dir of [base, projectPath, dataDir]) await mkdir(dir);
  const archive = execFileSync('git', ['archive', '--format=tar', baseline,
    ...['agent', 'core', 'shared'].map(name => 'LocalCode/source/src/' + name)],
    { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', base], { input: archive });

  for (let i = 0; i < 128; i++) {
    await writeFile(join(projectPath, 'mod'+i+'.js'), 'exports.task=()=>'+i+';\n'+'// background\n'.repeat(90));
  }
  const ctx = { projectPath, dataDir, runId:'demo', sessionId:'demo', evaluation:true,
    protectedRoots:[dataDir, join(temp.path, 'cache'), join(temp.path, 'logs')],
    approvalMode:'ask', maxResultChars:4000, emit(){}, requestApproval:async () => false };
  const builds = [];
  for (const [name, dir] of [['base', join(base, 'LocalCode', 'source')], ['candidate', source]]) {
    const outfile = join(temp.path, name+'.cjs');
    await build({ entryPoints:[join(dir, 'src', 'agent', 'tools.ts')], platform:'node',
      define:{ 'import.meta.url':JSON.stringify(pathToFileURL(pkg).href) }, target:'node24',
      format:'cjs', outfile, nodePaths:[join(source, 'node_modules')], bundle:true, external:['electron'] });
    builds.push([name, require(outfile).createWorkspaceTools]);
  }
  for (const [test, args] of Object.entries({
    path:{mode:'path', query:'mod88'}, common:{query:'exports.task', maxResults:20},
    absent:{query:'absent-symbol'}, single:{query:'task', path:'mod2.js'},
  })) {
    const ms = {base:[], candidate:[]};
    for (let i = 0; i < 4; i++) {
      for (const [name, tools] of (i%2 ? [...builds].reverse() : builds)) {
        const search = tools(ctx).find(tool => tool.name === 'search');
        const start = performance.now();
        const run = search.execute('fixed', args, undefined, undefined, {});
        if (test === 'single' && name === 'base') {
          await assert.rejects(run, /路径不是目录/);
          ms[name].push('rejected');
          continue;
        }
        const result = await run;
        ms[name].push(Math.round(performance.now() - start));
        const text = result.content[0].text;
        if (test === 'path') assert.ok(text.includes('mod88.js'));
        if (test === 'common') assert.ok(text.includes('exports.task'));
        if (test === 'absent') assert.ok(!text.includes('exports.task'));
        if (test === 'single') assert.ok(text.includes('mod2.js:1'));
      }
    }
    console.log(test, ms);
  }
} finally {
  await temp.remove();
}
