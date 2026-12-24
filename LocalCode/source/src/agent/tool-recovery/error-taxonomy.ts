import { isWorkspaceAccessError } from '../../core/workspace-context.js';

/**
 * Canonical tool outcome & error taxonomy aligned with src/agent/telemetry.ts.
 * All codes are bounded enum strings and never embed paths, secrets, raw args,
 * or private file content.
 */
export type ToolErrorCode =
  | 'invalid_arguments'
  | 'path_type'
  | 'not_found'
  | 'invalid_regex'
  | 'no_results'
  | 'permission_denied'
  | 'repeated_call'
  | 'budget_exhausted'
  | 'tool_error'
  | 'cancelled';

export type ToolOutcomeCode = 'ok' | ToolErrorCode;

export interface ToolResultDetails {
  fullOutput: string;
  code: ToolOutcomeCode;
  errorCode?: ToolErrorCode;
  empty?: boolean;
  truncated?: boolean;
  matchCount?: number;
  matchedFiles?: number;
  scannedFiles?: number;
  skippedFiles?: number;
  targetKind?: 'file' | 'directory' | 'attachment_text' | 'attachment_folder' | 'glob_scoped';
  repeatCount?: number;
  [key: string]: unknown;
}

/**
 * Privacy-safe tool telemetry payload: contains only bounded enums, booleans,
 * and non-negative integers. Never contains paths, raw args, keys, or content.
 */
export interface SafeToolTelemetry {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  code: ToolOutcomeCode;
  errorCode?: ToolErrorCode;
  empty?: boolean;
  truncated?: boolean;
  matchCount?: number;
  scannedFiles?: number;
  repeatCount?: number;
}

const KNOWN_CODES = new Set<ToolOutcomeCode>([
  'ok',
  'invalid_arguments',
  'path_type',
  'not_found',
  'invalid_regex',
  'no_results',
  'permission_denied',
  'repeated_call',
  'budget_exhausted',
  'tool_error',
  'cancelled',
]);

export class ToolExecutionError extends Error {
  readonly errorCode: ToolErrorCode;
  readonly retryable: boolean;
  readonly recoveryHint?: string;

  constructor(
    errorCode: ToolErrorCode,
    message: string,
    options: { retryable?: boolean; recoveryHint?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ToolExecutionError';
    this.errorCode = errorCode;
    this.retryable = options.retryable ?? (errorCode !== 'permission_denied' && errorCode !== 'budget_exhausted' && errorCode !== 'cancelled');
    this.recoveryHint = options.recoveryHint;
  }
}

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    ((error as { name?: unknown }).name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR'),
  );
}

export function classifyErrorMessage(text: string): ToolErrorCode {
  if (/^(Validation failed for tool |Invalid arguments for tool |Tool .+ not found|工具 .+ 的参数无效)/.test(text)) {
    return 'invalid_arguments';
  }
  if (/死循环熔断|完全相同的工具调用/.test(text)) return 'repeated_call';
  if (/ENOTDIR|EISDIR|不是目录|不是文件|不是普通文件|需要目录/.test(text)) return 'path_type';
  if (/ENOENT|不存在/.test(text)) return 'not_found';
  if (/正则表达式|Invalid regular expression/.test(text)) return 'invalid_regex';
  if (/EPERM|EACCES|拒绝|权限|不允许|只允许|受保护|探索范围|只读|未指定工作区|评测只能访问|路径穿越|硬链接|目录链接|私有数据/.test(text)) {
    return 'permission_denied';
  }
  if (/预算|调用上限|步数上限/.test(text)) return 'budget_exhausted';
  if (/已取消|aborted/i.test(text)) return 'cancelled';
  return 'tool_error';
}

export function classifyToolError(error: unknown): ToolErrorCode {
  if (error instanceof ToolExecutionError) return error.errorCode;
  if (isAbortError(error)) return 'cancelled';
  if (isWorkspaceAccessError(error)) return 'permission_denied';
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'not_found';
    if (code === 'ENOTDIR' || code === 'EISDIR') return 'path_type';
    if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return classifyErrorMessage(message);
}

export function classifyToolOutcome(
  toolName: string,
  isError: boolean,
  result: unknown,
  fallbackText?: string,
): { code: ToolOutcomeCode; errorCode?: ToolErrorCode; empty: boolean } {
  const details = (result as { details?: { errorCode?: unknown; code?: unknown; empty?: unknown } } | null)?.details;
  const rawCode = details?.errorCode ?? details?.code;
  const text = fallbackText ?? extractTextFromResult(result);
  if (typeof rawCode === 'string' && KNOWN_CODES.has(rawCode as ToolOutcomeCode)) {
    const code = rawCode as ToolOutcomeCode;
    const empty = typeof details?.empty === 'boolean' ? details.empty : code === 'no_results';
    if (code !== 'ok') {
      return { code, errorCode: isError || code !== 'no_results' ? code : undefined, empty };
    }
    if (!isError) return { code: 'ok', empty };
  }
  if (!isError) {
    if (toolName === 'search' && text.startsWith('未找到匹配项。')) {
      return { code: 'no_results', empty: true };
    }
    return { code: 'ok', empty: Boolean(details?.empty) };
  }
  const errorCode = classifyErrorMessage(text);
  return { code: errorCode, errorCode, empty: false };
}

function extractTextFromResult(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '');
  const value = result as { details?: { fullOutput?: unknown }; content?: { type: string; text?: string }[] };
  if (typeof value.details?.fullOutput === 'string') return value.details.fullOutput;
  return (value.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
}

function sanitizeHostPaths(message: string): string {
  // Redact Windows drive paths (e.g. C:\Users\foo\bar.ts) and UNC/root paths from raw OS errors.
  return message
    .replace(/[A-Za-z]:\\(?:[^\s"'`,;:|*?<>)]+\\)*[^\s"'`,;:|*?<>)]*/g, '[路径已隐藏]')
    .replace(/\\\\[^\s"'`,;:|*?<>)]+(?:\\[^\s"'`,;:|*?<>)]+)*/g, '[路径已隐藏]');
}

/**
 * Convert raw OS/filesystem errors into path-sanitized, actionable tool errors
 * while strictly preserving WorkspaceAccessError, AbortError, and existing
 * ToolExecutionError instances.
 */
export function formatActionableToolError(toolName: string, error: unknown): Error {
  if (isWorkspaceAccessError(error) || isAbortError(error) || error instanceof ToolExecutionError) {
    return error as Error;
  }
  const err = error instanceof Error ? error : new Error(String(error ?? '未知工具错误'));
  const errno = (err as NodeJS.ErrnoException).code;
  const msg = err.message;

  if (errno === 'ENOENT') {
    const hintByTool: Record<string, string> = {
      search: '目标路径不存在，未执行搜索，也未自动扩大范围。可选方式：核对相对路径拼写、用 list_files 确认目录结构，或自行决定是否省略 path 在根目录搜索。',
      read_file: '目标文件不存在，未读取。可选方式：用 list_files 或 search（mode: "path"）确认准确文件路径。',
      read_outline: '目标文件不存在，无法提取大纲。可选方式：用 list_files 或 search（mode: "path"）确认文件路径。',
      list_files: '目标目录不存在，无法列出内容。可选方式：检查路径拼写，或对父目录调用 list_files。',
      edit_file: '目标文件不存在，无法编辑。可选方式：核对路径、用 list_files 确认，或若确需新建文件使用 write_file。',
      explore_codebase: '探索范围目录不存在。可选方式：用 list_files 确认目录路径，或自行决定是否调整 scopePath。',
    };
    return new ToolExecutionError(
      'not_found',
      hintByTool[toolName] ?? '目标路径不存在，未执行，也未自动扩大范围。可选方式：用 list_files 确认有效路径。',
      { cause: err },
    );
  }

  if (errno === 'ENOTDIR' || errno === 'EISDIR' || msg === '路径不是目录。' || msg === '路径不是普通文件。') {
    const isDirExpected = errno === 'ENOTDIR' || msg === '路径不是目录。';
    if (toolName === 'read_file') {
      return new ToolExecutionError(
        'path_type',
        '目标路径是目录，不是文件，无法直接读取。可选方式：用 list_files 查看该目录内容，再按需读取具体文件。',
        { cause: err },
      );
    }
    if (toolName === 'read_outline') {
      return new ToolExecutionError(
        'path_type',
        '目标路径是目录，不是文件，无法提取符号大纲。可选方式：用 list_files 查看目录内容，再对具体源码文件提取大纲。',
        { cause: err },
      );
    }
    if (toolName === 'list_files') {
      return new ToolExecutionError(
        'path_type',
        '目标路径是文件，不是目录，无法列出子项。可选方式：用 read_file 或 read_outline 查看该文件，或对其父目录调用 list_files。',
        { cause: err },
      );
    }
    if (toolName === 'explore_codebase') {
      return new ToolExecutionError(
        'path_type',
        '探索范围 scopePath 需要是目录，当前目标是文件。可选方式：传其所在父目录或调整 scopePath。',
        { cause: err },
      );
    }
    return new ToolExecutionError(
      'path_type',
      isDirExpected
        ? '目标路径不是目录。可选方式：提供目录路径，或对文件使用 read_file / read_outline。'
        : '目标路径是目录，不是文件。可选方式：提供具体文件路径，或使用 list_files 查看目录。',
      { cause: err },
    );
  }

  if (errno === 'EACCES' || errno === 'EPERM') {
    return new ToolExecutionError(
      'permission_denied',
      '访问目标路径时权限不足（被系统拒绝），未执行。未自动重试，也未扩大范围或绕过权限限制。',
      { retryable: false, cause: err },
    );
  }

  if (errno === 'ENAMETOOLONG' || errno === 'EINVAL') {
    return new ToolExecutionError(
      'invalid_arguments',
      '目标路径或参数格式无效（超出长度或含非法字符），未执行。请核对参数后重试。',
      { cause: err },
    );
  }

  if (errno === 'EBUSY' || errno === 'EAGAIN') {
    return new ToolExecutionError(
      'tool_error',
      '目标文件暂时被其他进程占用或资源繁忙，未完成操作。确认未被占用后可再决定是否重试。',
      { retryable: true, cause: err },
    );
  }

  if (errno) {
    const cleaned = sanitizeHostPaths(msg);
    if (cleaned !== msg) {
      return new ToolExecutionError(classifyErrorMessage(msg), cleaned, { cause: err });
    }
  }

  return err;
}

export function appendWarningToError(error: unknown, warning: string): Error {
  if (!warning) return error instanceof Error ? error : new Error(String(error));
  // Preserve security and abort error instances/messages untouched.
  if (isWorkspaceAccessError(error) || isAbortError(error)) return error as Error;
  if (error instanceof ToolExecutionError) {
    return new ToolExecutionError(error.errorCode, `${error.message}${warning}`, {
      retryable: error.retryable,
      recoveryHint: error.recoveryHint,
      cause: error.cause ?? error,
    });
  }
  const err = error instanceof Error ? error : new Error(String(error));
  const code = classifyToolError(err);
  return new ToolExecutionError(code, `${err.message}${warning}`, { cause: err });
}
