import { expect, it } from 'vitest';
import { projectEvent } from '../src/agent/telemetry.js';
import { classifyToolOutcome } from '../src/agent/tool-recovery/index.js';
import { managedTransport } from '../src/agent/transport.js';
import { pruneContextMessages } from '../src/agent/engine.js';

it('drops unknown strings and private usage before writing logs', () => {
  const privateValue = 'personal_identifier';
  const event = projectEvent({ type:'model_usage', actor:'parent', reason:privateValue, toolId:privateValue,
    status:privateValue, code:privateValue, toolName:privateValue, model:privateValue, args:{ privateValue },
    usage:{ input:2, output:-1, cacheRead:Infinity, extra:privateValue }, stopReason:'error' });
  expect(event).toEqual({schema:2, type:'model_usage', actor:'parent', stage:'model', code:'model_error',
    stopReason:'error', usage:{input:2}});
  expect(projectEvent({ type: privateValue })).toBeUndefined();
});

it.each([
  ['Validation failed for tool search', 'invalid_arguments'], ['ENOTDIR','path_type'], ['ENOENT','not_found'],
  ['Invalid regular expression','invalid_regex'], ['用户拒绝','permission_denied'], ['死循环熔断','repeated_call'],
  ['调用上限','budget_exhausted'], ['some private value','tool_error'],
])('classifies SDK errors without retaining %s', (text, code) => {
  expect(classifyToolOutcome('search', true, {}, text).code).toBe(code);
});

it('distinguishes empty search from errors and from file text', () => {
  expect(classifyToolOutcome('search', false, {}, '未找到匹配项。').code).toBe('no_results');
  expect(classifyToolOutcome('read_file', false, {}, 'ENOENT').code).toBe('ok');
});

it.each([true,false])('distinguishes HTTP rejection from a disconnected transport (%s)', async http => {
  const events: unknown[] = [];
  const transport = managedTransport({
    signal:new AbortController().signal, acquire:async () => ({release(){}}), progress(){},
    telemetry: (type, fields) => events.push(projectEvent({type,...fields})),
    fetch: async () => {
      if (http) return new Response('private',{status:403});
      throw Error('private');
    },
  });
  await expect(transport.fetch('https://example.invalid')).rejects.toThrow();
  expect(events.at(-1)).toMatchObject({ type:'request_error', code:http ? 'model_error' : 'transport' });
  expect(JSON.stringify(events)).not.toContain('private');
});

it('never substitutes another result after compaction recycles an id or position', () => {
  const prunedCache = new Map<string,string>();
  const run = (value: string) => pruneContextMessages([{ role:'tool', content:(value + '\n').repeat(60) }],
    { protectRecentToolResults:0, forcePrune:true, prunedCache })[0].content;
  expect(run('old')).toContain('已折叠');
  expect(run('fresh')).not.toContain('old');
});
