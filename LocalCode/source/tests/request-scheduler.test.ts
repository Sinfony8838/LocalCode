import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestScheduler, parallelChildren } from '../src/main/request-scheduler';

afterEach(() => { vi.useRealTimers(); });

describe('dynamic read-only request leases', () => {
  it('requires a supported provider and explicit dynamic mode, with serial override', () => {
    for (const mode of ['auto', 'ultra']) {
      for (const provider of ['openai', 'anthropic', 'responses']) {
        expect(parallelChildren(mode, provider)).toBe(true);
        expect(parallelChildren(mode, provider, true)).toBe(false);
      }
      expect(parallelChildren(mode, 'ollama')).toBe(false);
      expect(parallelChildren(mode, 'unknown')).toBe(false);
    }
    for (const mode of [undefined, 'off', 'high', 'native', 'gated']) {
      expect(parallelChildren(mode, 'openai')).toBe(false);
    }
  });

  it('only two siblings overlap and a waiting different run cannot be overtaken', () => {
    const scheduler = new RequestScheduler(0);
    const grants: string[] = [];
    const acquire = (owner: string, id: string, child = true) =>
      scheduler.acquire('g', owner, id, () => grants.push(owner + id), child);
    acquire('a', 'parent', false);
    acquire('a', '1');
    acquire('a', '2');
    acquire('a', '2');
    acquire('a', '3');
    acquire('b', '1');
    acquire('a', '4');
    expect(grants).toEqual(['aparent']);
    scheduler.release('g', 'a', 'parent');
    expect(grants).toEqual(['aparent', 'a1', 'a2']);
    scheduler.release('g', 'b', '1'); // Cannot release a's active lease using the same id.
    expect(grants).toHaveLength(3);
    scheduler.release('g', 'a', '1');
    expect(grants.at(-1)).toBe('a3');
    scheduler.cancel('a', '2');
    expect(grants).toHaveLength(4);
    scheduler.release('g', 'a', '3');
    expect(grants.at(-1)).toBe('b1');
    scheduler.cancel('b');
    expect(grants.at(-1)).toBe('a4');
    acquire('a', 'regular', false);
    expect(grants.at(-1)).toBe('a4');
    scheduler.cancel('a');
    expect(scheduler.hasActive('g', 'a')).toBe(false);
    expect(grants).toHaveLength(6);
  });

  it('applies the minimum start interval, cooldown and owner cleanup across both slots', () => {
    vi.useFakeTimers();
    const scheduler = new RequestScheduler();
    const grants: string[] = [];
    for (const id of ['1', '2', '3', '4', '5']) {
      scheduler.acquire('g', 'a', id, () => grants.push(id), true);
    }
    vi.advanceTimersByTime(999);
    expect(grants).toEqual(['1']);
    vi.advanceTimersByTime(1);
    expect(grants).toEqual(['1', '2']);
    scheduler.release('g', 'a', '1', Date.now() + 5000);
    scheduler.release('g', 'a', '2', Date.now() + 1000);
    scheduler.cancel('a', '3');
    vi.advanceTimersByTime(4999);
    expect(grants).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(grants.at(-1)).toBe('4');
    vi.advanceTimersByTime(1000);
    expect(grants.at(-1)).toBe('5');
    scheduler.acquire('g', 'b', '6', () => grants.push('6'));
    scheduler.cancel('a');
    vi.advanceTimersByTime(1000);
    expect(grants).toEqual(['1', '2', '4', '5', '6']);
    expect(scheduler.hasActive('g', 'a')).toBe(false);
    expect(scheduler.hasActive('g', 'b')).toBe(true);
    scheduler.cancel('b');
    expect(vi.getTimerCount()).toBe(0);
  });
});
