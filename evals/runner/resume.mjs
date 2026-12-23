import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { LIMIT, UNIT, cost, MAX_OUTPUT } from './budget.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function verifyLedger(rows, result) {
  if (!Array.isArray(rows) || !rows.length || rows.length !== result.requests ||
      new Set(rows.map(r => r.id)).size !== rows.length) throw Error('Invalid request history');
  let spent = 0, held = 0, missing = 0;
  for (const r of rows) {
    if (!r.id || r.maxOutput !== MAX_OUTPUT || !r.promptBound || r.reserved !== cost(r.promptBound, r.maxOutput))
      throw Error('Invalid reservation');
    if (r.charged === null) {
      held += r.reserved;
      missing++;
    } else {
      if (!r.input || r.input > r.promptBound || r.output > r.maxOutput ||
          r.charged !== cost(r.input, r.output, r.cached)) throw Error('Invalid settlement');
      spent += r.charged;
    }
  }
  if (spent + held > LIMIT || result.reservedCny !== (spent + held) / UNIT ||
      result.peakCostCny !== spent / UNIT || result.missingUsage !== missing) throw Error('Budget mismatch');
}

// Explicit resumption never repeats a trial. The review covers the exact preserved
// prefix, including unresolved charges, plus the code which will run the suffix.
export async function reviewTransport(dir, manifest, currentCommit) {
  const prefix = [];
  let gap = false;
  for (const [task, policy] of manifest.matrix) {
    const slot = task + '-' + policy;
    const folder = path.join(dir, slot);
    const st = await lstat(folder).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!st) { gap = true; continue; }
    if (gap || !st.isDirectory() || st.isSymbolicLink()) throw Error('Invalid or non-contiguous pilot history');
    const [resultBytes, ledgerBytes, patchBytes] = await Promise.all(
      ['result.json','requests.json','patch.json'].map(file => readFile(path.join(folder, file))));
    const r = JSON.parse(resultBytes);
    if (r.task !== task || r.policy !== policy || r.model !== manifest.model ||
        r.source !== 'deepseek' || !r.trace?.length || r.patchSha256 !== hash(patchBytes) ||
        r.grade?.version !== manifest.verifier || r.grade?.taskVersion !== manifest.taskVersion ||
        !['passed','failed','timeout'].includes(r.grade.status) ||
        !['completed','failed','interrupted','truncated','timeout','budget','transport'].includes(r.status))
      throw Error('Review rejected: ' + slot);
    verifyLedger(JSON.parse(ledgerBytes), r);
    prefix.push({ slot, status:r.status, reservedCny:r.reservedCny, result:hash(resultBytes),
      ledger:hash(ledgerBytes), patch:r.patchSha256 });
  }
  if (!gap || !prefix.some(p => p.status === 'transport')) throw Error('No interrupted pilot to continue');
  const runner = {};
  for (const name of ['gateway','pilot','resume','budget','drive']) {
    runner[name] = hash(await readFile(new URL('./' + name + '.mjs', import.meta.url)));
  }
  const record = { originalManifest:hash(JSON.stringify(manifest)), currentCommit, runner, prefix };
  return { record, digest:hash(JSON.stringify(record)) };
}
