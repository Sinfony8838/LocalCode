import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const resolve = createRequire(new URL('../../LocalCode/source/package.json', import.meta.url)).resolve;
const { QuickJS } = await import(pathToFileURL(resolve('quickjs-wasi')).href);
const wasm = await readFile(resolve('quickjs-wasi/quickjs.wasm'));
const { script, modules, timeout } = workerData;
const deadline = Date.now() + timeout;
const vm = await QuickJS.create({ wasm, memoryLimit: 32 * 1024 * 1024, interruptHandler: () => Date.now() >= deadline });

// This function is serialized into QuickJS. All its objects live inside WASM.
function guest(files, script) {
  const cache = Object.create(null);
  let stdout = '', stderr = '';
  const process = {
    argv: ['node', 'cmd'], env: Object.create(null), platform: 'linux', execArgv: [],
    stdout: { isTTY: false, write: s => { stdout += s; } },
    stderr: { isTTY: false, write: s => { stderr += s; } },
    exit(code) { throw Error('Unexpected exit ' + code); }
  };
  class EventEmitter {
    constructor() { this._events = Object.create(null); }
    on(name, cb) { (this._events[name] ??= []).push(cb); return this; }
    listenerCount(name) { return this._events[name]?.length ?? 0; }
    emit(name, ...args) {
      const list = this._events[name] ?? [];
      for (const cb of [...list]) cb.apply(this, args);
      return list.length > 0;
    }
  }
  EventEmitter.EventEmitter = EventEmitter;
  const builtins = { events: EventEmitter, process, fs: {}, child_process: {},
    path: { basename: s => s.split('/').pop(), extname: s => s.match(/\.[^.\/]+$/)?.[0] ?? '' }
  };
  function loader(dir) {
    return function require(id) {
      const name = id.replace(/^node:/, '');
      if (Object.hasOwn(builtins, name)) return builtins[name];
      const local = name === '.' ? 'index.js' : name.replace(/^\.\//, '');
      const file = dir + local + (local.endsWith('.js') ? '' : '.js');
      if (!Object.hasOwn(files, file)) throw Error('Unavailable in guest: ' + id);
      if (!cache[file]) {
        const mod = cache[file] = { exports: {} };
        Function('require', 'module', 'exports', files[file])(loader(file.startsWith('lib/') ? 'lib/' : ''), mod, mod.exports);
      }
      return cache[file].exports;
    };
  }
  globalThis.process = process;
  globalThis.console = { log: (...a) => { stdout += a.join(' ') + '\n'; }, error: (...a) => { stderr += a.join(' ') + '\n'; } };
  Function('require', script)(loader(''));
  if (stdout.length + stderr.length > 262144) throw Error('Oversized output');
  return JSON.stringify([stdout, stderr]);
}

try {
  const json = vm.evalCode('(' + guest.toString() + ')(' + JSON.stringify(modules) + ',' + JSON.stringify(script) + ')').consume(v => v.toString());
  const [stdout, stderr] = JSON.parse(json);
  if (typeof stdout !== 'string' || typeof stderr !== 'string' || json.length > 524288) throw Error('Invalid output');
  parentPort.postMessage({ code: 0, stdout, stderr, timedOut: false });
} catch (e) {
  const timedOut = Date.now() >= deadline;
  parentPort.postMessage({ code: timedOut ? 124 : 1, stdout: '', stderr: String(e.message).slice(0, 400), timedOut });
} finally { vm.dispose(); }
