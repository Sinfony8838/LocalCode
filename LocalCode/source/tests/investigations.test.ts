import { describe, expect, it, vi } from 'vitest';
import { Investigations, topicsFor } from '../src/agent/investigations';
import { projectEvent } from '../src/agent/telemetry';
import { hasReceipt } from '../src/agent/engine';
import type { RunRequest } from '../src/shared/contracts';

const task = '检查 summaryCache 失效。修复 invoiceIndex 冲突。验证 archiveMode 兼容性。';
const signal = new AbortController().signal;
const ready = (batch: Investigations) => { batch.observe('export function entry() {}'); return batch; };

describe('autonomous read-only dispatch', () => {
  it('excludes generic constraints while keeping distinct modules', () => {
    expect(topicsFor('修复 parser。仅修改 lib 下已有的 JS 文件。请直接修复并简述依据，独立测试由外部运行。', 'ultra')).toEqual([]);
    expect(topicsFor('修复 src/index.ts 中的 getOwner。修复 src/routes.ts 中的 hideLabels。', 'auto')).toHaveLength(2);
  });

  it('requires finite input and output counts for dynamic cloud requests', () => {
    const req = { agentMode:'auto', provider:{kind:'openai'} } as RunRequest;
    const usage = {input:0, output:9, cacheRead:10, cacheWrite:0};
    expect(hasReceipt(req, usage)).toBe(true);
    expect(hasReceipt(req, {...usage, cacheRead:0})).toBe(false);
    expect(hasReceipt(req, {...usage, output:0})).toBe(false);
    expect(hasReceipt(req, {...usage, input:Infinity})).toBe(false);
    expect(hasReceipt(req)).toBe(false);
  });
  it('requires independent questions and visible project evidence, ignoring sequential steps', async () => {
    for (const prompt of ['修复 invoiceIndex。', '检查 keyName。然后修复 otherName。', '修复 sameName。检查 sameName。',
      '检查 keyName。修复 otherName。不要委派。']) expect(topicsFor(prompt, 'auto')).toEqual([]);
    const launch = vi.fn();
    const batch = new Investigations(task, 'auto', () => 9, false, launch);
    batch.observe('// summaryCache');
    expect(await batch.afterRead(signal)).toEqual([]);
    batch.observe('const summaryCache = build();');
    batch.observe('export function invoiceIndex() {}');
    batch.observe('const archiveMode = false;');
    expect(await batch.afterRead(signal)).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  });

  it('combines model plans and system proposals without duplicating an investigation', async () => {
    const launch = vi.fn(async ({question}) => question);
    const batch = ready(new Investigations(task, 'auto', () => 12, false, launch));
    const answers = await batch.afterRead(signal, ['check summaryCache']);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('invoiceIndex');
    expect(await batch.explicit({question:'检查 invoiceIndex'}, signal)).toContain('已有');
    await batch.explicit({question:'check summaryCache'}, signal);
    expect(launch.mock.calls).toHaveLength(2);
    expect(await batch.afterRead(signal)).toEqual([]);
  });

  it('does not conflate identical scoped questions in distinct directories', async () => {
    const launch = vi.fn(async () => 'ok');
    const batch = new Investigations(task, 'auto', () => 12, false, launch);
    for (const scopePath of ['one','two','two']) await batch.explicit({question:'检查 fooService',scopePath},signal);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('shares six steps, withholds two for the parent and does not start under budget', async () => {
    let remaining = 7;
    const sources: string[] = [];
    const batch = ready(new Investigations(task, 'auto', () => remaining, false, async (input, source, _, spend) => {
      sources.push(source);
      for (let n = 0; n < 5; n++) { if (spend()) remaining--; await Promise.resolve(); }
      return input.question;
    }));
    expect(await batch.afterRead(signal)).toEqual([]);
    remaining = 8;
    expect(await batch.afterRead(signal)).toHaveLength(2);
    expect(sources).toEqual(['system','system']);
    expect(remaining).toBe(2);
    await batch.explicit({question:'verify thirdParty'}, signal);
    expect(sources).toHaveLength(2);
  });

  it('can withdraw a queued question when an earlier verified line answers it', async () => {
    const serial: Investigations = ready(new Investigations(task, 'auto', () => 15, true, async input => {
      serial.observe('const invoiceIndex = 0;');
      return input.question;
    }));
    expect(await serial.afterRead(signal)).toHaveLength(1);
  });

  it('prioritizes independent review in Ultra and keeps valid siblings on failure', async () => {
    const launch = vi.fn(async ({question}) => {
      if (!question.includes('archiveMode')) throw Error('failed');
      return question;
    });
    const auto = ready(new Investigations(task, 'auto', () => 20, false, launch));
    expect(await auto.afterRead(signal)).toEqual([]);
    const ultra = ready(new Investigations(task, 'ultra', () => 20, false, launch));
    expect(await ultra.afterRead(signal)).toEqual([expect.stringMatching(/独立核查.*archiveMode/)]);
    expect(launch).toHaveBeenCalledTimes(4);
  });

  it('aborts active investigations and never starts queued work after cancellation', async () => {
    for (const serial of [true,false]) {
      const ctl = new AbortController();
      const started: AbortSignal[] = [];
      const batch = ready(new Investigations(task, 'auto', () => 18, serial, async (_, __, pending) => {
        started.push(pending);
        return new Promise((_, reject) => pending.addEventListener('abort', () => reject(pending.reason)));
      }));
      const result = batch.afterRead(ctl.signal);
      ctl.abort();
      await expect(result).rejects.toMatchObject({name:'AbortError'});
      expect(started).toHaveLength(serial ? 1 : 2);
      expect(started.every(s => s.aborted)).toBe(true);
    }
  });

  it('shares one timeout and drops waiting work', async () => {
    let count = 0;
    const batch = ready(new Investigations(task, 'auto', () => 18, true, async (_, __, pending) => {
      count++;
      return new Promise((_, reject) => pending.addEventListener('abort', () => reject(pending.reason)));
    }, 25));
    expect(await batch.afterRead(signal)).toEqual([expect.stringContaining('超时')]);
    expect(count).toBe(1);
  });

  it('exposes only allowlisted modes and sources to the trace', () => {
    expect(projectEvent({ type:'delegation_proposal', source:'system', agentMode:'auto', question:'secret', scopePath:'private' }))
      .toEqual({schema:2,type:'delegation_proposal',stage:'delegation',source:'system',agentMode:'auto'});
    expect(projectEvent({ type:'delegation_start', source:'secret', agentMode:'high' }))
      .toEqual({schema:2,type:'delegation_start',stage:'delegation'});
  });
});
