import { Worker } from 'node:worker_threads';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

// Only these files enter the WASM guest. Neither host require nor a host function
// is injected into the candidate. Expected results stay with the parent grader.
const commander = ['index.js', ...['command', 'option', 'error', 'help', 'argument', 'suggestSimilar'].map(x => 'lib/' + x + '.js')];
export async function run({ cwd, args, timeoutMs = 5000, files = commander }) {
  async function source(name) {
    if (!/^(?:index\.js|smoke\.cjs|lib\/[a-zA-Z0-9_-]+\.js)$/.test(name)) throw Error('Invalid module name');
    const file = path.join(cwd, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) throw new Error('Invalid evaluation file: ' + name);
    return readFile(file, 'utf8');
  }
  if (!(await lstat(path.join(cwd, 'lib'))).isDirectory()) throw new Error('Invalid lib directory');
  const script = args[0] === '-e' ? args[1] : args[0] === 'smoke.cjs' ? await source('smoke.cjs') : null;
  if (typeof script !== 'string') throw new Error('Unsupported evaluation entry point');
  const modules = Object.fromEntries(await Promise.all(files.map(async name => [name, await source(name)])));
  const timeout = Math.min(timeoutMs, 15000);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./guest.mjs', import.meta.url), {
      workerData: { script, modules, timeout }, env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 }
    });
    const timer = setTimeout(() => finish({ code: 124, stdout: '', stderr: 'Timeout', timedOut: true }), timeout);
    function finish(result, error) {
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    worker.once('message', msg => finish(msg));
    worker.once('error', err => finish(null, err));
    worker.once('exit', code => finish(null, new Error('Verifier exited: ' + code)));
  });
}
