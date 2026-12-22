// Frozen calibration patches. They never enter an agent workspace or the
// verifier's guest script. 'partial' intentionally passes the public example.
import { taskFiles } from '../tasks/index.mjs';

function replace(source, old, next) {
  if (source.split(old).length !== 2) throw Error('Stale calibration patch');
  return source.replace(old, () => next);
}

export async function controlPatch(taskId, kind) {
  if (!['reference', 'alternative', 'partial'].includes(kind)) throw Error('Unknown control');
  const base = await taskFiles(taskId);
  const option = base.get('lib/option.js');
  const alternate = kind === 'alternative';
  if (taskId === 'cmd-01') {
    const begin = option.indexOf('    if (this._uniqueValues) {');
    const end = option.indexOf('    if (previous === this.defaultValue', begin);
    if (begin < 0 || begin >= end) throw Error('Stale calibration patch');
    const implementation = {
      reference: `    if (this._uniqueValues && Array.isArray(previous) &&
        previous !== this.defaultValue && previous.includes(value)) return previous;
`,
      alternative: `    if (this._uniqueValues) {
      const current = Array.isArray(previous) && previous !== this.defaultValue ? previous : [];
      return Array.from(new Set([...current, value]));
    }
`,
      partial: `    if (this._uniqueValues) {
      return Array.from(new Set([...(previous || []), value]));
    }
`,
    };
    return { 'lib/option.js': option.slice(0, begin) + implementation[kind] + option.slice(end) };
  }
  const metadata = alternate
    ? 'this.presetDisplay = label === undefined ? undefined : { label };'
    : 'this.presetLabel = label;';
  const help = {
    reference: `if (option.presetLabel !== '') {
        extraInfo.push('preset: ' + (option.presetLabel ?? JSON.stringify(option.presetArg)));
      }`,
    alternative: `const label = option.presetDisplay?.label;
      if (label === undefined) extraInfo.push('preset: ' + JSON.stringify(option.presetArg));
      else if (label.length) extraInfo.push('preset: ' + label);`,
    partial: `extraInfo.push('preset: ' + (option.presetLabel || JSON.stringify(option.presetArg)));`,
  };
  return {
    'lib/option.js': replace(option, 'if (label) this.presetLabel = label;', metadata),
    'lib/command.js': replace(base.get('lib/command.js'),
      'val = option.presetLabel || option.presetArg;', 'val = option.presetArg;'),
    'lib/help.js': replace(base.get('lib/help.js'),
      'extraInfo.push(`preset: ${JSON.stringify(option.presetArg ?? option.presetLabel)}`);', help[kind]),
  };
}
