import test from 'node:test';
import assert from 'node:assert/strict';
import { files, protocol, queries, regressions, rounds, score, summarize } from '../runner/retrieval-cases.mjs';

const query = id => queries.find(q => q.id === id);
const row = ([file, n], sep = ':') => `${file}:${n}${sep} ${files[file][n - 1]}`;
const sample = (...rows) => ({ text: rows.join('\n'), truncated: false });

test('public retrieval protocol pins all sources, targets, budgets and repetitions', () => {
  assert.equal(protocol, 'c88343262644985bbe80c317cc1b88ec5a30b023c0aaa0e6272e65e667d1662c');
  assert.equal(Object.keys(files).length, 128);
  for (const q of queries) {
    const control = score(q, sample(...q.targets.map(t => row(t))));
    assert.ok(control.complete && control.top5 && !control.truncated, q.id);
  }
});

test('rank counts visible matches, excludes context, and rejects a sixth result as a Top5 hit', () => {
  const q = query('common');
  const target = row(q.targets[0]);
  const noise = Array.from({ length: 5 }, (_, i) => row([`tests/rule${i}.test.js`, 1]));
  assert.ok(score(q, sample('--', row(['src/fees.js', 2], '-'), ...noise.slice(0, 4), target)).top5);
  const late = score(q, sample(...noise, target));
  assert.ok(late.complete && !late.top5);
  assert.ok(!score(q, sample(row(q.targets[0], '-'))).top5);
});

test('missing, clipped, stale or duplicate evidence cannot complete a cross-file target', () => {
  const q = query('cross');
  const [a, b, c] = q.targets.map(t => row(t));
  const hidden = score(q, { ...sample(a, b, b), fullOutput: c });
  assert.equal(hidden.found, 2);
  assert.ok(hidden.top5 && !hidden.complete);
  const clipped = score(q, sample(a, b, c.slice(0, -1)));
  assert.ok(clipped.truncated && clipped.clippedLine && !clipped.complete);
  assert.ok(!score(q, sample(a, b, c + ' stale')).complete);
  assert.ok(score(q, sample(a, b, row(q.targets[2], '-'))).complete);
  assert.throws(() => score(q, sample(row(['tests/rule0.test.js', 3]))), /outside search scope/);
  assert.throws(() => score(q, sample('x'.repeat(q.limit + 1))), /over context budget/);
});

test('retain failures and check median, nearest-rank P95, missing and duplicate runs', () => {
  const samples = Array.from({ length: rounds }, (_, i) => queries.map(q => ({
    id: q.id, round: i + 1, ms: [7, 1, 2, 9, 6, 4][i], failed: i === 0,
    ...sample(...q.targets.map(t => row(t))),
  }))).flat();
  const first = summarize(samples)[0];
  assert.equal(first.failed, 1);
  assert.equal(first.top5, rounds - 1);
  assert.equal(first.complete, rounds - 1);
  assert.equal(first.medianMs, 5);
  assert.equal(first.p95Ms, 9);
  assert.throws(() => summarize(samples.slice(1)), /incomplete run/);
  assert.throws(() => summarize([samples[queries.length], ...samples.slice(1)]));
});

test('a gain on another line does not cancel out a lost cross-file target', () => {
  const q = query('cross');
  const [a, b, c] = q.targets.map(t => row(t));
  const trial = (line, round = 1) => [{ ...sample(a, line), id: q.id, round }];
  assert.deepEqual(regressions(trial(b), trial(c)), [{ id: q.id, round: 1, lost: [1], lostTop5: false }]);
  assert.throws(() => regressions(trial(b), trial(b, 2)));
});
