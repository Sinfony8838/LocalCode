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

function alternativeHintFor(toolName: string, errorCode?: ToolErrorCode): string {
  if (toolName === 'search') {
    if (errorCode === 'invalid_regex') {
      return '请改设 isRegex: false 做普通文本搜索，或简化正则表达式。';
    }
    if (errorCode === 'not_found' || errorCode === 'path_type') {
      return '请先用 list_files 确认目录/文件路径，或省略 path 在项目根目录搜索。';
    }
    return '请调整 query/includePattern，或改用 list_files、read_outline、read_file 定位代码。';
  }
  if (toolName === 'read_file') {
    return '请先用 list_files 或 search（mode: "path"）确认文件路径，或改用 read_outline 查看符号行号。';
  }
  if (toolName === 'edit_file') {
    return '请先用 read_file 重新读取目标行区间，核对精确文本与缩进后再编辑。';
  }
  return '请更换排查方法、调整参数，或改用其他工具继续。';
}

export class ToolLoopGuard {
  private readonly successWarnAt: number;
  private readonly successTripAt: number;
  private readonly failureWarnAt: number;
  private readonly failureTripAt: number;
  private readonly emptySearchHintAt: number;
  private readonly toolErrorStreakHintAt: number;

  private lastCallKey = '';
  private consecutiveRepeatCount = 0;
  private readonly recentKeys: string[] = [];
  private readonly failedCallCounts = new Map<string, number>();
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
  }

  reset(): void {
    this.lastCallKey = '';
    this.consecutiveRepeatCount = 0;
    this.recentKeys.length = 0;
    this.failedCallCounts.clear();
    this.emptySearchStreak = 0;
    this.errorStreakTool = '';
    this.errorStreakCount = 0;
    this.oscillationDetected = false;
  }

  /**
   * Called before invoking a tool implementation. Throws ToolExecutionError('repeated_call')
   * when consecutive identical calls or recurring identical failing calls hit the breaker.
   */
  beforeCall(toolName: string, callKey: string): { repeatCount: number } {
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
  ): { warning?: string; repeatCount: number } {
    if (EXEMPT_TOOLS.has(toolName)) {
      return { repeatCount: 1 };
    }

    this.errorStreakTool = '';
    this.errorStreakCount = 0;
    this.failedCallCounts.delete(callKey);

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
        `<loop-warning>检测到连续 ${this.consecutiveRepeatCount} 次重复调用 ${toolName} 且参数完全相同，请立即更换排查策略或读取其他区域。</loop-warning>`,
      );
    } else if (this.detectAlternatingOscillation()) {
      this.oscillationDetected = true;
      warnings.push(
        `<loop-warning>检测到在两个相同工具调用之间反复交替且未修改文件，请跳出循环，更换排查方向或直接读取目标文件。</loop-warning>`,
      );
    }

    if (this.emptySearchStreak >= this.emptySearchHintAt) {
      warnings.push(
        `<recovery-hint>已连续 ${this.emptySearchStreak} 次搜索未找到匹配项。建议：1) 用 list_files 或 search（mode: "path"）确认文件名；2) 用 read_outline 查看关键文件符号；3) 放宽关键词、关闭 caseSensitive 或移除过窄的 includePattern。</recovery-hint>`,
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
  ): { warning?: string; failCount: number; streakCount: number } {
    if (EXEMPT_TOOLS.has(toolName)) {
      return { failCount: 1, streakCount: 1 };
    }

    // Never double-count the breaker's own rejection.
    if (errorCode === 'repeated_call') {
      return {
        failCount: this.failedCallCounts.get(callKey) ?? 0,
        streakCount: this.errorStreakCount,
      };
    }

    this.recordRecentKey(callKey);
    const failCount = (this.failedCallCounts.get(callKey) ?? 0) + 1;
    this.failedCallCounts.set(callKey, failCount);

    if (this.errorStreakTool === toolName) {
      this.errorStreakCount += 1;
    } else {
      this.errorStreakTool = toolName;
      this.errorStreakCount = 1;
    }

    const warnings: string[] = [];
    if (failCount >= this.failureWarnAt) {
      warnings.push(
        `<loop-warning>该完全相同的 ${toolName} 调用已累计失败 ${failCount} 次（类别：${errorCode}），请勿原样重试；${alternativeHintFor(toolName, errorCode)}</loop-warning>`,
      );
    } else if (this.errorStreakCount >= this.toolErrorStreakHintAt) {
      warnings.push(
        `<recovery-hint>工具 ${toolName} 已连续失败 ${this.errorStreakCount} 次，建议更换排查方式：${alternativeHintFor(toolName, errorCode)}</recovery-hint>`,
      );
    }

    return {
      warning: warnings.length ? `\n${warnings.join('\n')}` : undefined,
      failCount,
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
