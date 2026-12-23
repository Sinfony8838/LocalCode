import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const TASK_IDS = Object.freeze(['cmd-01', 'cmd-02']);
export const TASK_VERSION = 'commander-1';
export const UPSTREAM = Object.freeze({
  commit: '0692be58103e1ea8052d5d45ab11cc02e197eea5',
  archiveSha256: '2947dfe718b04103fd5c80e4b87bf5f3c44c2d940334542312ea3b17f2084f97',
  lockSha256: 'f0d8b92fc1120eddbc7f12e19416b888529b139d4cdb0ccbb5c152e61e9d8ffa',
  node: '24.14.0', npm: '11.9.0',
});

// Only the zero-dependency CommonJS runtime and its license enter the fixture.
const hashes = {
  'LICENSE': '04512a63dce4d2d506ad612dc0bd7681ccf6e3655f7b6eaef7dfac8323d1ec0b',
  'index.js': 'a1bb4f6511f3801f961ab3efe5b735e6f248dd52c3937b260fc6c0d85d1896b3',
  'lib/argument.js': 'bc36a8a2438a051556ee150ab5af0b4f6a017af243a43cc44a26bb42abea9bae',
  'lib/command.js': 'c161e3d99c26a125ec591a32f64f65975a7d7aac56dc29a5ff644d39d61c8831',
  'lib/error.js': '013d254f21524dc912aa61a53394d5ebb97e722be1c683f7bd2313c14597d521',
  'lib/help.js': '7d5757c053964023d45d82a4d4de01dadf32a2055f15d8ab58166914f035b9ea',
  'lib/option.js': 'b5cf136f3db9dd92654d3d3dfd82929079c3aef62584d7f11c9782e8576cec97',
  'lib/suggestSimilar.js': '6a3a368ace1abd1cc6b551ae10bcbae18eda3fed0fb0cfd60c7960c6663dad58',
};

const tasks = {
  'cmd-01': {
    prompt: '这份 Commander.js 分支中，链式 Option.uniqueValues() 用于可变长选项的内置收集器。现在 --tag A a A 会丢失小写 a，有默认数组时还会混入默认项。请修复：仅启用时按字符串精确相等去重，保留首次出现顺序，保留空串、大小写及空白差异。同一选项多次出现时继续去重，包括短旗标、长旗标和 choices()。未传参时保留默认数组，传入第一个值后完全替代它，不能修改默认数组。禁用 uniqueValues(false) 或未启用时保持原行为，包括重复值。保留原有 choices 校验、可选参数和自定义解析器行为。',
    edits: [
      ['lib/option.js', '  _collectValue(value, previous) {',
        `  uniqueValues(enabled = true) {
    this._uniqueValues = enabled;
    return this;
  }

  _collectValue(value, previous) {
    if (this._uniqueValues) {
      const items = Array.isArray(previous) ? previous.slice() : [];
      const normalize = (item) => item.trim().toLowerCase();
      if (!items.some((item) => normalize(item) === normalize(value))) {
        items.push(value);
      }
      return items;
    }`],
    ],
    smoke: `const { Command, Option } = require('./index.js');
const cmd = new Command().addOption(new Option('--tag <s...>').uniqueValues());
cmd.parse(['--tag', 'A', 'a', 'A'], { from: 'user' });
const actual = cmd.opts().tag;
if (JSON.stringify(actual) !== '["A","a"]') throw Error('tag: ' + JSON.stringify(actual));
console.log('ok');
`,
  },
  'cmd-02': {
    prompt: '这份 Commander.js 分支为 Option.preset(value, label) 增加了可选显示标签。现在 --port [n] 使用 preset("8080", "系统端口") 时，裸 --port 可能把标签交给解析器，帮助还会显示原始值。请修复：标签只影响帮助。对可选参数，Help.optionDescription 和命令帮助应在原 preset: 位置原样显示非空标签，不加引号；空字符串标签只隐藏整个 preset 项，不留下空括号；省略标签则沿用原 JSON 格式。多次 preset 调用以最后一次为准，包括取消旧标签。保留描述、choices、default、env 的原有顺序和格式，布尔和否定选项仍不展示预设。裸旗标使用预设原值（包括 0、false 和空串），显式参数优先，未传旗标仍按默认值处理。保留原有自定义解析、来源标记与多值收集行为。',
    edits: [
      ['lib/option.js', '  preset(arg) {', `  preset(arg, label) {
    if (label) this.presetLabel = label;`],
      ['lib/command.js', '        val = option.presetArg;', '        val = option.presetLabel || option.presetArg;'],
      ['lib/help.js', 'extraInfo.push(`preset: ${JSON.stringify(option.presetArg)}`);',
        'extraInfo.push(`preset: ${JSON.stringify(option.presetArg ?? option.presetLabel)}`);'],
    ],
    smoke: `const { Command, Option, Help } = require('./index.js');
const opt = new Option('--port [n]').preset('8080', '系统端口').argParser(Number);
const cmd = new Command().addOption(opt).parse(['--port'], { from: 'user' });
const desc = new Help().optionDescription(opt);
if (cmd.opts().port !== 8080 || desc !== '(preset: 系统端口)') throw Error(cmd.opts().port + ' / ' + desc);
console.log('ok');
`,
  },
};

export async function upstreamFiles() {
  const files = new Map();
  for (const [name, hash] of Object.entries(hashes)) {
    const bytes = await readFile(new URL('./commander/' + name, import.meta.url));
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Fixture hash mismatch: ' + name);
    files.set(name, bytes.toString('utf8'));
  }
  return files;
}

export async function taskFiles(taskId) {
  if (!TASK_IDS.includes(taskId)) throw Error('Unknown task');
  const files = await upstreamFiles();
  for (const [name, before, after] of tasks[taskId].edits) {
    const source = files.get(name);
    if (source.split(before).length !== 2) throw Error('Ambiguous fixture edit: ' + name);
    files.set(name, source.replace(before, () => after));
  }
  files.set('smoke.cjs', tasks[taskId].smoke);
  return files;
}

export async function prepareTask(taskId, workDir) {
  const files = await taskFiles(taskId);
  await mkdir(workDir, { recursive: true });
  if (!(await lstat(workDir)).isDirectory() || (await readdir(workDir)).length) throw Error('Expected an empty task directory');
  await mkdir(join(workDir, 'lib'));
  for (const [name, source] of files) {
    await writeFile(join(workDir, name), source, { flag: 'wx' });
  }
  return {
    prompt: tasks[taskId].prompt + ' 这是精简的 CommonJS 源码树。只能修改 lib 下已有 JS 文件，不新增或删除文件，不引入依赖，不更改测试。可阅读 smoke.cjs 中的公开示例，测试由外部判分器执行。请直接修复并简述依据。',
    version: TASK_VERSION,
  };
}
