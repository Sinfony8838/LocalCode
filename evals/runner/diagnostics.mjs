// Fault injection only. This protocol test has no provider adapter or live switch.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drive } from './drive.mjs';
import { scriptedActions } from './replay.mjs';
import { prepareTask } from '../tasks/index.mjs';

const root = fileURLToPath(new URL('../evidence/diagnostics-'+Date.now(), import.meta.url));
const invalid = ['read_file',{path:'lib/option.js',endLine:20}];
const missing = ['search',{path:'lib/absent.js',query:'private_probe_word'}];
const cases = [
  ['recover', [
    invalid, ['read_file',{path:'lib'}], missing,
    ['search',{isRegex:true,query:'['}], ['search',{query:'private_probe_word'}],
    ['read_file',{path:'../blocked.js'}], missing, missing,
    ['search',{path:'lib/option.js',query:'uniqueValues'}],
  ], ['invalid_arguments','path_type','not_found','invalid_regex','no_results','permission_denied',
      'not_found','repeated_call','ok']],
  ['stop',[invalid,invalid],['invalid_arguments','invalid_arguments']],
];
for (const [name,steps,expected] of cases) {
  const trialDir = join(root,name);
  await mkdir(trialDir,{recursive:true});
  const projectPath = join(trialDir,'worktree');
  const {prompt} = await prepareTask('cmd-01',projectPath);
  const result = await drive({trialDir,projectPath,policy:'solo',prompt,send:scriptedActions(steps),offline:true});
  const log = await readFile(join(trialDir,'data','logs','agent-'+result.runId+'.jsonl'),'utf8');
  assert.doesNotMatch(log,/private_probe_word|option\.js|absent\.js|blocked\.js|endLine|我的密钥/);
  const ends = result.trace.filter(e=>e.type==='tool_end');
  console.log(name,result.status,ends.map(e=>e.code).join(' '));
  assert.deepEqual(ends.map(e=>e.code),expected);
  if (name === 'recover') {
    assert.equal(result.status,'completed');
    assert.equal(ends[4].isError,false);
    assert.ok(ends.at(-1).matchCount>0);
  } else {
    assert.equal(result.status,'failed');
    assert.ok(result.trace.some(e=>e.type==='invalid_limit'));
  }
}
