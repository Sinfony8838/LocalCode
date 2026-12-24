import { createHash } from 'node:crypto';
import { ToolExecutionError, type ToolErrorCode, type ToolOutcomeCode } from './error-taxonomy.js';

export interface LoopGuardOptions {
  /** Emit <loop-warning> on Nth consecutive identical successful call (default 3). */
  successWarnAt?: number;
  /** Trip circuit breaker on Nth consecutive identical successful call (default 5). */
  successTripAt?: number;
  /** Emit <loop-warning> inside error on Nth identical failed call (default 2). */
  failureWarnAt?: number;
  /** Trip circuit breaker when attempting a call that already failed this many times (default 3 -> trips on 3rd attempt). */
  failureTripAt?: number;
  /** Consecutive empty search results before suggesting an alternative strategy (default 3). */
  emptySearchHintAt?: number;
  /** Consecutive failures of the same tool (even with varying args) before suggesting a strategy pivot (default 3). */
  toolErrorStreakHintAt?: number;
  /** Maximum distinct failed call keys / signatures retained in memory (default 200). */
  maxTrackedFailures?: number;
}

export interface LoopGuardStats {
  consecutiveRepeats: number;
  emptySearchStreak: number;
  consecutiveToolErrors: number;
  distinctFailedCalls: number;
  oscillationDetected: boolean;
}

const EXEMPT_TOOLS = new Set(['poll_process_output']);
const RESET_ON_SUCCESS_TOOLS = new Set(['edit_file', 'write_file']);
const DETERMINISTIC_SIGNATURE_ERRORS = new Set<ToolErrorCode>([
  'not_found',
  'path_type',
  'permission_denied',
  'invalid_regex',
]);

function hashSignature(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Normalizes a tool path for failure-signature deduplication WITHOUT trimming
 * leading or trailing whitespace (so permission boundaries remain distinct).
 */
function normalizeTargetForSignature(raw: string): string {
  let out = raw.replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  if (process.platform === 'win32') out = out.toLowerCase();
  return out;
}

/**
 * Privacy-safe hashed failure signature candidates derived from tool arguments.
 * Never embeds raw paths, queries, or arguments in logs/errors/telemetry.
 */
export function computeFailureSignatureCandidates(
  toolName: string,
  args: unknown,
): { pathSignature?: string; regexSignature?: string } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const record = args as Record<string, unknown>;
  const target =
    typeof record.path === 'string'
      ? record.path
      : typeof record.scopePath === 'string'
        ? record.scopePath
        : typeof record.cwd === 'string'
          ? record.cwd
          : undefined;
  const pathSignature = target !== undefined
    ? hashSignature(`${toolName}:path:${normalizeTargetForSignature(target)}`)
    : undefined;
  const regexSignature = toolName === 'search' && Boolean(record.isRegex) && typeof record.query === 'string'
    ? hashSignature(`${toolName}:regex:${record.query}`)
    : undefined;
  return { pathSignature, regexSignature };
}

export function computeFailureSignature(
  toolName: string,
  args: unknown,
  errorCode: ToolErrorCode,
): string | undefined {
  if (!DETERMINISTIC_SIGNATURE_ERRORS.has(errorCode)) return undefined;
  const candidates = computeFailureSignatureCandidates(toolName, args);
  if (errorCode === 'invalid_regex') return candidates.regexSignature;
  return candidates.pathSignature;
}

function alternativeHintFor(toolName: string, errorCode?: ToolErrorCode): string {
  if (errorCode === 'permission_denied') {
    return '该目标受权限策略或用户拒绝限制；未自动重试，也未扩大范围或绕过审批。';
  }
  if (toolName === 'search') {
    if (errorCode === 'invalid_regex') {
      return '可选方式：设 isRegex: false 做字面搜索，或简化正则表达式。';
    }
    if (errorCode === 'not_found' || errorCode === 'path_type') {
      return '可选方式：核对路径类型与拼写，用 list_files 确认范围，或自行决定是否调整 path。';
    }
    return '可选方式：调整 query/includePattern，或改用其他只读工具确认结构。';
  }
  if (toolName === 'read_file') {
    return '可选方式：用 list_files 或 search（mode: "path"）确认路径，或用 read_outline 查看符号行号。';
  }
  if (toolName === 'edit_file') {
    return '可选方式：重新读取目标行区间，核对精确文本与缩进后再决定如何修改。';
  }
  return '可选方式：核对参数与约束条件，或由当前任务自行选择其他策略。';
}

export class ToolLoopGuard {
  private readonly successWarnAt: number;
  private readonly successTripAt: number;
  private readonly failureWarnAt: number;
  private readonly failureTripAt: number;
  private readonly emptySearchHintAt: number;
  private readonly toolErrorStreakHintAt: number;
  private readonly maxTrackedFailures: number;

  private lastCallKey = '';
  private consecutiveRepeatCount = 0;
  private readonly recentKeys: string[] = [];
  private readonly failedCallCounts = new Map<string, number>();
  private readonly signatureFailureCounts = new Map<string, { count: number; errorCode: ToolErrorCode }>();
  private emptySearchStreak = 0;
  private errorStreakTool = '';
  private errorStreakCount = 0;
  private oscillationDetected = false;

  constructor(options: LoopGuardOptions = {}) {
    this.successWarnAt = options.successWarnAt ?? 3;
    this.successTripAt = options.successTripAt ?? 5;
    this.failureWarnAt = options.failureWarnAt ?? 2;
    this.failureTripAt = options.failureTripAt ?? 3;
    this.emptySearchHintAt = options.emptySearchHintAt ?? 3;
    this.toolErrorStreakHintAt = options.toolErrorStreakHintAt ?? 3;
    this.maxTrackedFailures = Math.max(16, options.maxTrackedFailures ?? 200);
  }

  reset(): void {
    this.lastCallKey = '';
    this.consecutiveRepeatCount = 0;
    this.recentKeys.length = 0;
    this.failedCallCounts.clear();
    this.signatureFailureCounts.clear();
    this.emptySearchStreak = 0;
    this.errorStreakTool = '';
    this.errorStreakCount = 0;
    this.oscillationDetected = false;
  }

  /**
   * Called before invoking a tool implementation. Throws ToolExecutionError('repeated_call')
   * when consecutive identical calls, recurring identical failing calls, or repeated
   * deterministic target failures hit the breaker.
   */
  beforeCall(
    toolName: string,
    callKey: string,
    candidateSignatures: string[] = [],
  ): { repeatCount: number } {
    if (EXEMPT_TOOLS.has(toolName)) {
      return { repeatCount: 1 };
    }
    if (callKey === this.lastCallKey) {
      this.consecutiveRepeatCount += 1;
    } else {
      this.lastCallKey = callKey;
      this.consecutiveRepeatCount = 1;
    }

    const priorFailures = this.failedCallCounts.get(callKey) ?? 0;
    if (priorFailures >= this.failureTripAt - 1) {
      const attempt = priorFailures + 1;
      throw new ToolExecutionError(
        'repeated_call',
        `检测到完全相同的工具调用（${toolName}）已累计失败 ${priorFailures} 次（第 ${attempt} 次重复尝试），已触发死循环熔断。${alternativeHintFor(toolName)}`,
        { retryable: false },
      );
    }

    for (const sig of candidateSignatures) {
      const sigEntry = this.signatureFailureCounts.get(sig);
      if (sigEntry && sigEntry.count >= this.failureTripAt - 1) {
        const attempt = sigEntry.count + 1;
        throw new ToolExecutionError(
          'repeated_call',
          `检测到相同目标/条件的工具调用（${toolName}，类别：${sigEntry.errorCode}）已累计失败 ${sigEntry.count} 次（第 ${attempt} 次重复尝试），已触发死循环熔断。${alternativeHintFor(toolName, sigEntry.errorCode)}`,
          { retryable: false },
        );
      }
    }

    if (this.consecutiveRepeatCount >= this.successTripAt) {
      throw new ToolExecutionError(
        'repeated_call',
        `检测到连续 ${this.consecutiveRepeatCount} 次完全相同的工具调用（${toolName}），已触发死循环熔断。请更换排查方法或直接汇报当前进展。`,
        { retryable: false },
      );
    }

    return { repeatCount: this.consecutiveRepeatCount };
  }

  afterSuccess(
    toolName: string,
    callKey: string,
    outcomeCode: ToolOutcomeCode,
    clearedSignatures: string[] = [],
  ): { warning?: string; repeatCount: number } {
    if (EXEMPT_TOOLS.has(toolName)) {
      return { repeatCount: 1 };
    }

    this.errorStreakTool = '';
    this.errorStreakCount = 0;
    this.failedCallCounts.delete(callKey);
    for (const sig of clearedSignatures) {
      this.signatureFailureCounts.delete(sig);
    }

    if (RESET_ON_SUCCESS_TOOLS.has(toolName)) {
      this.reset();
      return { repeatCount: 1 };
    }

    this.recordRecentKey(callKey);

    if (toolName === 'search' && outcomeCode === 'no_results') {
      this.emptySearchStreak += 1;
    } else {
      this.emptySearchStreak = 0;
    }

    const warnings: string[] = [];
    if (this.consecutiveRepeatCount >= this.successWarnAt) {
      warnings.push(
        `<loop-warning>检测到连续 ${this.consecutiveRepeatCount} 次重复调用 ${toolName} 且参数完全相同，请避免原样重复。</loop-warning>`,
      );
    } else if (this.detectAlternatingOscillation()) {
      this.oscillationDetected = true;
      warnings.push(
        `<loop-warning>检测到在两个相同工具调用之间反复交替且未修改文件，请跳出重复循环。</loop-warning>`,
      );
    }

    if (this.emptySearchStreak >= this.emptySearchHintAt) {
      warnings.push(
        `<recovery-hint>已连续 ${this.emptySearchStreak} 次搜索未找到匹配项（未自动扩大范围）。可选方式：核对文件名（mode: "path" 或 list_files）、查看符号大纲（read_outline），或自行调整关键词/caseSensitive/includePattern。</recovery-hint>`,
      );
    }

    return {
      warning: warnings.length ? `\n${warnings.join('\n')}` : undefined,
      repeatCount: this.consecutiveRepeatCount,
    };
  }

  afterFailure(
    toolName: string,
    callKey: string,
    errorCode: ToolErrorCode,
    failureSignature?: string,
  ): { warning?: string; failCount: number; streakCount: number } {
    if (EXEMPT_TOOLS.has(toolName)) {
      return { failCount: 1, streakCount: 1 };
    }

    // Never count cancellations, budget caps, or the breaker's own rejection.
    if (errorCode === 'repeated_call' || errorCode === 'cancelled' || errorCode === 'budget_exhausted') {
      return {
        failCount: this.failedCallCounts.get(callKey) ?? 0,
        streakCount: this.errorStreakCount,
      };
    }

    this.recordRecentKey(callKey);
    const failCount = (this.failedCallCounts.get(callKey) ?? 0) + 1;
    this.setBounded(this.failedCallCounts, callKey, failCount);

    let sigCount = 0;
    if (failureSignature && DETERMINISTIC_SIGNATURE_ERRORS.has(errorCode)) {
      const prev = this.signatureFailureCounts.get(failureSignature);
      sigCount = (prev?.count ?? 0) + 1;
      this.setBounded(this.signatureFailureCounts, failureSignature, { count: sigCount, errorCode });
    }

    if (this.errorStreakTool === toolName) {
      this.errorStreakCount += 1;
    } else {
      this.errorStreakTool = toolName;
      this.errorStreakCount = 1;
    }

    const effectiveCount = Math.max(failCount, sigCount);
    const warnings: string[] = [];
    if (failCount >= this.failureWarnAt) {
      warnings.push(
        `<loop-warning>该完全相同的 ${toolName} 调用已累计失败 ${failCount} 次（类别：${errorCode}），请勿原样重试；${alternativeHintFor(toolName, errorCode)}</loop-warning>`,
      );
    } else if (sigCount >= this.failureWarnAt) {
      warnings.push(
        `<loop-warning>针对同一目标/条件的 ${toolName} 调用已累计失败 ${sigCount} 次（类别：${errorCode}），仅调整无关参数不会消除该错误；${alternativeHintFor(toolName, errorCode)}</loop-warning>`,
      );
    } else if (this.errorStreakCount >= this.toolErrorStreakHintAt) {
      warnings.push(
        `<recovery-hint>工具 ${toolName} 已连续失败 ${this.errorStreakCount} 次。${alternativeHintFor(toolName, errorCode)}</recovery-hint>`,
      );
    }

    return {
      warning: warnings.length ? `\n${warnings.join('\n')}` : undefined,
      failCount: effectiveCount,
      streakCount: this.errorStreakCount,
    };
  }

  getStats(): LoopGuardStats {
    return {
      consecutiveRepeats: this.consecutiveRepeatCount,
      emptySearchStreak: this.emptySearchStreak,
      consecutiveToolErrors: this.errorStreakCount,
      distinctFailedCalls: this.failedCallCounts.size,
      oscillationDetected: this.oscillationDetected,
    };
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > this.maxTrackedFailures) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private recordRecentKey(callKey: string): void {
    this.recentKeys.push(callKey);
    if (this.recentKeys.length > 24) {
      this.recentKeys.shift();
    }
  }

  private detectAlternatingOscillation(): boolean {
    const n = this.recentKeys.length;
    if (n < 6) return false;
    const a = this.recentKeys[n - 6];
    const b = this.recentKeys[n - 5];
    if (a === b) return false;
    return (
      this.recentKeys[n - 4] === a &&
      this.recentKeys[n - 3] === b &&
      this.recentKeys[n - 2] === a &&
      this.recentKeys[n - 1] === b
    );
  }
}
