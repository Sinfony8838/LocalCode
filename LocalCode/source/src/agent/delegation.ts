import { createHash } from 'node:crypto';
import { normalizeRelative, readWorkspaceText, workspacePathKey } from '../core/workspace.js';
import type { WorkspaceContext } from '../core/workspace-context.js';
import type { RunRequest } from '../shared/contracts.js';

type Policy = NonNullable<RunRequest['delegationPolicy']>;
export type Exploration = { question: string; scopePath?: string };
export const MAX_EXPLORE_STEPS = 6;
export class InvestigationLimit extends Error {
  constructor() { super('只读探索已达到工具预算上限。'); }
}
const PARENT_RESERVE = 2; // one edit and one verification, after the exploration tool itself
const scopeKey = (scope = '') => workspacePathKey(normalizeRelative(scope, true));

export function resolveDelegationPolicy(explicit?: Policy): Policy {
  const value = explicit ?? process.env.LOCALCODE_DELEGATION_POLICY;
  if (value === 'solo' || value === 'gated' || value === 'native') return value;
  if (explicit !== undefined) throw new Error('未知的委派策略。');
  return 'native';
}

export function decideDelegation(policy: Policy, input: Exploration, remainingTools: number,
  evidenceCount: number, history: ReadonlyMap<string, number>) {
  const scope = scopeKey(input.scopePath);
  const question = input.question.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[?!.。]+$/u, '');
  const key = JSON.stringify([scope, question]);
  if (policy === 'solo') return { key, allowed: false, reason: 'disabled' };
  if (policy === 'native') return { key, allowed: true, reason: 'native' };
  if (!question) return { key, allowed: false, reason: 'empty_question' };
  if (remainingTools < MAX_EXPLORE_STEPS + PARENT_RESERVE) return { key, allowed: false, reason: 'tool_budget' };
  if (history.get(key) === evidenceCount) return { key, allowed: false, reason: 'duplicate' };
  return { key, allowed: true, reason: history.has(key) ? 'new_evidence' : 'new_question' };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const inScope = (file: string, scope: string) => !scope || file.startsWith(scope + '/');

/** Register only actual source lines exposed by a tool, never paths parsed from arbitrary file contents. */
export class SourceEvidence {
  private readonly lines = new Map<string, Map<number, string>>();
  private readonly revisions = new Map<string, number>();
  private revision = 0;

  version(scope = ''): number {
    const prefix = scopeKey(scope);
    let version = 0;
    for (const [file, revision] of this.revisions) if (inScope(file, prefix)) version = Math.max(version, revision);
    return version;
  }

  readonly observe = (path: string, line: number, text: string) => {
    if (!text.trim()) return;
    const file = workspacePathKey(path);
    if (!this.lines.has(file)) this.lines.set(file, new Map());
    const hash = digest(text);
    if (this.lines.get(file)!.get(line) === hash) return;
    this.lines.get(file)!.set(line, hash);
    this.revisions.set(file, ++this.revision);
  };

  count(scope = ''): number {
    const prefix = scopeKey(scope);
    let count = 0;
    for (const [file, lines] of this.lines) if (inScope(file, prefix)) count += lines.size;
    return count;
  }

  /** A citation proves line provenance, not that the model interpreted the line correctly. */
  async check(summary: string, scope: string, ctx: WorkspaceContext, signal: AbortSignal, onVerified?: (line: string) => void) {
    let citationCount = 0;
    let verifiedCount = 0;
    const files = new Map<string, string[]>();
    const verified: string[] = [];
    for (const match of summary.matchAll(/([^\s\x60"'()[\]{},，。；：、<>]+):(\d+)(?![\w])/gu)) {
      signal.throwIfAborted();
      citationCount++;
      try {
        const path = normalizeRelative(match[1]);
        const line = Number(match[2]);
        const key = workspacePathKey(path);
        const hash = this.lines.get(key)?.get(line);
        if (!hash || !inScope(key, scopeKey(scope))) continue;
        if (!files.has(key)) files.set(key, (await readWorkspaceText(ctx, path)).split(/\r?\n/));
        const current = files.get(key)?.[line - 1];
        if (current !== undefined && digest(current) === hash) { verifiedCount++; verified.push(current); }
      } catch { /* Removed, unreadable, and unsafe paths are unverified. */ }
    }
    signal.throwIfAborted();
    if (onVerified && citationCount === verifiedCount) verified.forEach(onVerified);
    return { citationCount, verifiedCount };
  }
}

export interface ChildRun {
  delegationId: string;
  evidence: SourceEvidence;
  signal: AbortSignal;
}
type Telemetry = (type: string, fields: Record<string, unknown>) => void;

export class DelegationController {
  readonly evidence = new SourceEvidence();
  private readonly history = new Map<string, number>();
  private sequence = 0;
  constructor(private readonly policy: Policy, private readonly workspace: WorkspaceContext,
    private readonly telemetry: Telemetry, private readonly timeoutMs = 45_000) {}

  async explore(input: Exploration, remainingTools: number, parentSignal: AbortSignal,
    invoke: (child: ChildRun) => Promise<string>, parentToolId?: string, source: 'model' | 'system' = 'model',
    onVerified?: (line: string) => void): Promise<string> {
    parentSignal.throwIfAborted();
    const delegationId = 'd' + ++this.sequence;
    const policy = this.policy;
    const log = (type: string, fields: Record<string, unknown> = {}) =>
      this.telemetry(type, { policy, delegationId, parentToolId, source, ...fields });
    log(source === 'system' ? 'delegation_proposal' : 'delegation_request');
    const evidenceCount = this.evidence.count(input.scopePath);
    const revision = this.evidence.version(input.scopePath);
    const { key, allowed, reason } = decideDelegation(policy, input, remainingTools, revision, this.history);
    log('delegation_decision', { allowed, reason, remainingTools, evidenceCount });
    if (!allowed) {
      return reason === 'tool_budget' ? '剩余工具次数不足，请直接修改并核实结果。'
        : '本次未委派。请自行查证新线索，避免重复调查同一问题。';
    }
    this.history.set(key, revision);
    log('delegation_start');
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(this.timeoutMs)]);
    const evidence = new SourceEvidence();
    const fallback = '只读探索未返回可核实的证据。请在剩余额度内自行读取和验证。';
    try {
      const summary = await invoke({ delegationId, evidence, signal });
      signal.throwIfAborted();
      if (policy === 'native') {
        log('delegation_end', { status: 'completed', reason: 'unchecked' });
        return summary;
      }
      const counts = await evidence.check(summary, input.scopePath ?? '', this.workspace, signal, onVerified);
      const verified = counts.citationCount > 0 && counts.citationCount === counts.verifiedCount;
      log('delegation_end', { status: verified ? 'completed' : 'fallback',
        reason: verified ? 'verified' : 'invalid_citation', ...counts });
      return verified ? summary : fallback;
    } catch (error) {
      // Autonomous investigations also have a shared deadline upstream of this controller.
      const cancelled = parentSignal.aborted && parentSignal.reason?.name !== 'TimeoutError';
      const reason = cancelled ? 'cancelled' : signal.aborted ? 'timeout'
        : error instanceof InvestigationLimit ? 'tool_budget' : 'child_error';
      log('delegation_end', { status: cancelled ? 'cancelled' : policy === 'native' ? 'failed' : 'fallback', reason });
      if (cancelled || policy === 'native') throw error;
      if (reason === 'tool_budget') return '只读调查已达工具上限，未返回核实结果。请主任务在剩余预算内自行核对。';
      return fallback;
    }
  }
}
