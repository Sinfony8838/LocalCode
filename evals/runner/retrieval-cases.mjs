// Public, synthetic regression only. No access to task fixtures, holdouts or model responses.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const baseline = 'a60e25bf9c1c4fc8032692d53422d6e83acc2dca';
export const rounds = 6;
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const fees = 'src/fees.js';
const invoice = 'src/invoice.js';
const labels = 'src/labels.js';
const schema = 'src/schema.js';
const background = '// background\n'.repeat(90);
export const files = {
  [fees]: [
    'export function applyRegionFee(amount) {',
    '  const feePolicy = "net-before-tax";',
    '  return { amount, feePolicy };',
    '}',
  ],
  [invoice]: [
    'import { applyRegionFee } from "./fees.js";',
    'import { InvoiceLabel } from "./labels.js";',
    'export function printInvoice(amount) {',
    '  return InvoiceLabel(applyRegionFee(amount));',
    '}',
  ],
  [labels]: [
    'export function InvoiceLabel(row) {',
    '  return row.feePolicy + ": " + row.amount;',
    '}',
  ],
  [schema]: [
    ...Array.from({ length: 35 }, (_, i) => `// schemaField${i}: ${'x'.repeat(58)}`),
    'export const schemaField = "feePolicy";',
    `export const specialLabel = "${'y'.repeat(330)}" + "invoiceSuffix";`,
  ],
};
for (let i = 0; i < 124; i++) {
  const name = i < 32 ? `tests/rule${i}.test.js` : `plugins/module${i}.js`;
  files[name] = [
    `// applyRegionFee example ${i}`,
    i < 32 ? 'export function InvoiceLabel() { return "mock"; }' : '// usage example',
    '// out-of-scope feePolicy',
    ...background.trimEnd().split('\n'),
  ];
}

// Each target requires a complete source line. Context can supply extra evidence.
export const queries = [
  { id: 'common', args: { query: 'applyRegionFee', maxResults: 20 }, limit: 4000,
    targets: [[fees, 1]] },
  { id: 'rare', args: { query: 'net-before-tax', contextLines: 1 }, limit: 4000,
    targets: [[fees, 2], [fees, 3]] },
  { id: 'noise', args: { query: 'InvoiceLabel', maxResults: 8 }, limit: 4000,
    targets: [[labels, 1]] },
  { id: 'cross', args: { query: 'feePolicy', path: 'src', contextLines: 1 }, limit: 1800,
    targets: [[fees, 2], [labels, 2], [schema, 36]] },
  { id: 'small-window', args: { query: 'schemaField', path: schema }, limit: 1800,
    targets: [[schema, 36]] },
  { id: 'large-window', args: { query: 'schemaField', path: schema }, limit: 4000,
    targets: [[schema, 36]] },
  { id: 'long-line', args: { query: 'invoiceSuffix', path: schema }, limit: 4000,
    targets: [[schema, 37]] },
];
export const protocol = digest(JSON.stringify({ baseline, rounds, files, queries }));

// Only API-facing text can earn credit. Neither fullOutput nor observation callbacks qualify.
export function score(query, sample) {
  if (sample.failed) return { failed: true, top5: false, found: 0, targets: [], complete: false, chars: 0 };
  const { text, truncated } = sample;
  assert.equal(typeof text, 'string');
  assert.equal(typeof truncated, 'boolean');
  assert.ok(text.length <= query.limit, 'over context budget');
  const visible = new Set();
  let rank = 0;
  let top5 = false;
  let clippedLine = false;
  for (const row of text.split(/\r?\n/)) {
    const match = /^([^:]+):(\d+)([:-]) (.*)$/.exec(row);
    if (!match) continue;
    const [, file, number, sep, snippet] = match;
    const scope = query.args.path;
    assert.ok(!scope || file === scope || file.startsWith(scope + '/'), 'outside search scope');
    const source = files[file]?.[Number(number) - 1];
    assert.equal(typeof source, 'string', 'unknown source location');
    if (sep === ':') rank++;
    if (source !== snippet) {
      clippedLine ||= source.startsWith(snippet);
      continue;
    }
    const target = query.targets.findIndex(([f, n]) => file === f && Number(number) === n);
    if (target < 0) continue;
    visible.add(target);
    if (sep === ':' && rank <= 5 && snippet.toLowerCase().includes(query.args.query.toLowerCase())) top5 = true;
  }
  return { failed: false, top5, found: visible.size, targets: [...visible], complete: visible.size === query.targets.length,
    clippedLine, truncated: truncated || clippedLine, chars: text.length };
}

// Aggregate rates can hide a lost target replaced by a newly visible one.
export function regressions(base, candidate) {
  assert.equal(base.length, candidate.length);
  const losses = [];
  for (const [index, before] of base.entries()) {
    const after = candidate[index];
    const { id, round } = before;
    assert.equal(after.id, id);
    assert.equal(after.round, round);
    const query = queries.find(q => q.id === id);
    const a = score(query, before);
    const b = score(query, after);
    const lost = a.targets.filter(i => !b.targets.includes(i));
    const lostTop5 = a.top5 && !b.top5;
    if (lost.length || lostTop5) losses.push({ id, round, lost, lostTop5 });
  }
  return losses;
}

export function summarize(samples) {
  assert.equal(samples.length, rounds * queries.length, 'incomplete run');
  return queries.map(query => {
    const rows = samples.filter(s => s.id === query.id);
    assert.deepEqual(rows.map(s => s.round), Array.from({ length: rounds }, (_, i) => i + 1));
    const grades = rows.map(s => score(query, s));
    const count = field => grades.filter(g => g[field]).length;
    const ms = rows.map(s => s.ms).sort((a, b) => a - b);
    assert.ok(ms.every(n => Number.isFinite(n) && n >= 0));
    const mid = Math.floor(ms.length / 2);
    const median = ms.length % 2 ? ms[mid] : (ms[mid - 1] + ms[mid]) / 2;
    return { id: query.id, n: rows.length, failed: count('failed'), top5: count('top5'),
      complete: count('complete'), truncated: count('truncated'), clippedLine: count('clippedLine'),
      meanChars: grades.reduce((sum, g) => sum + g.chars, 0) / grades.length,
      medianMs: median, p95Ms: ms[Math.ceil(ms.length * 0.95) - 1] };
  });
}
