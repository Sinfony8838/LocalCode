import { writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// Units are 1e-8 CNY. DeepSeek Flash peak tariff, reviewed 2026-12-22.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Cached input is a subset of prompt_tokens. Reasoning is included in completion_tokens.
export const MODEL = 'deepseek-flash';
export const MODEL_SNAPSHOT = 'DeepSeek-V4.1-Flash-1214';
export const UNIT = 100_000_000;
export const LIMIT = 2 * UNIT;
export const MAX_OUTPUT = 4096;
export const PRICE = { input: 200, cached: 4, output: 800 };
export function cost(input, output, cached = 0) {
  if (![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2_000_000) || cached > input)
    throw new Error('Unusable token counts');
  return (input - cached) * PRICE.input + output * PRICE.output + cached * PRICE.cached;
}

export class Budget {
  constructor(file, limit = LIMIT) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > LIMIT) throw Error('Invalid trial limit');
    this.limit = limit;
    this.file = file;
    this.rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(this.rows) || this.rows.some(r => !Number.isSafeInteger(r.reserved) ||
      r.reserved <= 0 || (r.charged !== null && (!Number.isSafeInteger(r.charged) || r.charged < 0)))) throw Error('Invalid ledger');
  }
  get committed() { return this.rows.reduce((sum, r) => sum + (r.charged ?? r.reserved), 0); }
  save() {
    const tmp = this.file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(this.rows, null, 2), { flag: 'wx', flush: true });
    renameSync(tmp, this.file);
  }
  // One owner process per trial, synchronous durable reservation before any I/O.
  reserve(promptBound, maxOutput) {
    const reserved = cost(promptBound, maxOutput);
    if (!promptBound || !maxOutput || maxOutput > MAX_OUTPUT || this.committed + reserved > this.limit) return null;
    const id = randomUUID();
    this.rows.push({ id, reserved, promptBound, maxOutput, charged: null });
    this.save();
    return id;
  }
  settle(id, usage, snapshot) {
    const row = this.rows.find(r => r.id === id);
    if (!row || row.charged !== null || !usage || !usage.prompt_tokens) return false;
    const input = usage.prompt_tokens, output = usage.completion_tokens;
    const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    if (usage.prompt_cache_miss_tokens != null && usage.prompt_cache_miss_tokens + cached !== input)
      throw Error('Inconsistent cache counts');
    const charged = cost(input, output, cached);
    Object.assign(row, { input, output, cached, charged });
    if (snapshot) Object.assign(row, {snapshot, settledAt:new Date().toISOString()});
    this.save();
    if (input > row.promptBound || output > row.maxOutput) throw Error('Provider exceeded reservation');
    return true;
  }
}
