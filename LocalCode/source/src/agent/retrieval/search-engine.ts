import fs from 'node:fs/promises';
import path from 'node:path';
import { childResource, containsPath, readResourceText, resolveResource, resourceWorkspace, type ResolvedResource } from '../../core/resources.js';
import { MAX_FILE_BYTES, normalizeRelative, walkWorkspaceFiles } from '../../core/workspace.js';
import { isWorkspaceAccessError, pathKey, workspaceBoundary } from '../../core/workspace-context.js';
import { ToolExecutionError, formatActionableToolError, isAbortError, type ToolResultDetails } from '../tool-recovery/error-taxonomy.js';
import { compileGlobToRegExp, hasGlobMagic, matchesIncludePattern, normalizeGlobPath, splitGlobPath } from './glob.js';
import type { WorkspaceToolContext } from '../tools.js';

export interface SearchOptimizationFlags {
  /**
   * Reuse a single validated workspaceBoundary per directory search and verify
   * each candidate with realpath + open/fstat/read instead of redundant
   * resolveResource + readResourceText boundary traversals. Default: true.
   */
  fastBoundaryRead?: boolean;
  /**
   * Skip splitting files that cannot contain the literal. Default: true.
   */
  fastLineScan?: boolean;
  /**
   * Cap retained raw line text to 301 chars per line (lossless for 300-char
   * display and complete-line observeSource checks) and enforce a global
   * retained-character budget across matched file groups. Default: true.
   */
  boundedRetention?: boolean;
}

export interface SearchParams {
  query: string;
  path?: string;
  mode?: 'content' | 'path';
  isRegex?: boolean;
  caseSensitive?: boolean;
  includePattern?: string;
  contextLines?: number;
  maxResults?: number;
}

export interface SearchObservedLine {
  file: string;
  number: number;
  line: string;
  rendered: string;
  offset: number;
  complete: boolean;
}

export interface SearchExecutionResult {
  text: string;
  details: Omit<ToolResultDetails, 'fullOutput'>;
  observedLines: SearchObservedLine[];
}

export type ResolveTargetFn = (
  input: string,
  options: { directory?: boolean; write?: boolean; allowMissing?: boolean },
  id: string,
  signal?: AbortSignal,
  preview?: string,
) => Promise<ResolvedResource>;

const MAX_SCAN_FILES = 5000;
const MAX_LINE_SCAN_CHARS = 10_000;
const MAX_DISPLAY_LINE_CHARS = 300;
const MAX_MATCHES_COLLECTED_PER_FILE = 200;
const MAX_TOTAL_READ_BYTES = 16 * 1024 * 1024;
const MAX_MATCHED_FILES_RETAINED = 200;
const MAX_RETAINED_CHARS = 2 * 1024 * 1024;
const SEARCH_TIME_BUDGET_MS = 5_000;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Lightweight static guard against catastrophic nested quantifiers (ReDoS),
 * e.g. `(a+)+`, `(.*a){10}`, `([a-z]+)*`.
 */
export function hasUnsafeRegexPattern(pattern: string): boolean {
  // Nested quantifiers on groups: (...+...)+, (...*...)*, (...+...){2,}
  if (/\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\s*\d+\s*,)/.test(pattern)) return true;
  // Adjacent unbounded wildcards like .*.*.*
  if (/(\.\*){3,}|(\.\+){3,}/.test(pattern)) return true;
  return false;
}

function isDriveRoot(input: string): boolean {
  if (!path.isAbsolute(input)) return false;
  const resolved = path.resolve(input);
  return path.parse(resolved).root === resolved;
}

function isDefinitionLikeLine(line: string): boolean {
  return /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|function|interface|type|enum|def|func|fn|struct|trait)\b/.test(line)
    || /^\s*(?:module\.)?exports\.[A-Za-z_$]/.test(line)
    || /^\s*(?:(?:public|private|protected|static|async|get|set)\s+)*[A-Za-z_$#][A-Za-z0-9_$]*\s*\([^)]*\)\s*(?::[^{;]+)?\{/.test(line);
}

function filePriorityBonus(displayPath: string): number {
  const lower = displayPath.toLowerCase();
  let score = 0;
  if (/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|cpp|c|h)$/.test(lower)) score += 6;
  if (/(^|\/)(src|lib|packages|core|app)\//.test(lower)) score += 4;
  if (/(^|\/)(test|tests|__tests__|spec|fixtures|mocks)\/|\.(test|spec)\./.test(lower)) score -= 5;
  if (/\.(min\.js|map|lock|svg|snap)$|package-lock\.json/.test(lower)) score -= 12;
  // Prefer shallower paths slightly on ties
  const depth = lower.split('/').length;
  score -= Math.min(depth, 10) * 0.2;
  return score;
}

function computeRelativeToScope(file: string, scopeRelative: string): string {
  const normFile = normalizeGlobPath(file);
  const normScope = normalizeGlobPath(scopeRelative);
  if (!normScope) return normFile;
  if (normFile.toLowerCase() === normScope.toLowerCase()) {
    return normFile.split('/').pop() ?? normFile;
  }
  if (normFile.toLowerCase().startsWith(`${normScope.toLowerCase()}/`)) {
    return normFile.slice(normScope.length + 1);
  }
  return normFile;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface FileMatchGroup {
  file: string;
  display: string;
  totalLines: number;
  /** Retain only matched & context lines instead of the full file body to bound memory. */
  retainedLines: Map<number, string>;
  retainedChars: number;
  matchIndices: number[];
  totalMatchesInFile: number;
  score: number;
}

function retainLineForDisplay(rawLine: string, boundedRetention: boolean): string {
  // Keeping up to MAX_DISPLAY_LINE_CHARS + 1 chars is lossless for both 300-char
  // display and complete-line observeSource checks (length <= 300).
  if (boundedRetention && rawLine.length > MAX_DISPLAY_LINE_CHARS) {
    return rawLine.slice(0, MAX_DISPLAY_LINE_CHARS + 1);
  }
  return rawLine;
}

function isWorseGroup(a: FileMatchGroup, b: FileMatchGroup): boolean {
  return a.score < b.score || (a.score === b.score && a.display.localeCompare(b.display) > 0);
}

async function canonicalPrivateRoot(dataDir: string): Promise<string> {
  const abs = path.resolve(dataDir);
  try {
    return await fs.realpath(abs);
  } catch {
    return abs;
  }
}

// A directory scan never follows a replaced entry. Compare the opened object
// to the validated file before reading and limit the read to the reserved size.
async function readCandidate(
  boundary: Awaited<ReturnType<typeof workspaceBoundary>>,
  privateRoot: string, relative: string, reserve: (bytes: number) => boolean,
): Promise<string | undefined> {
  const expected = path.resolve(boundary.root, normalizeRelative(relative));
  if (!containsPath(boundary.root, expected) || containsPath(privateRoot, expected)) return;
  boundary.rejectProtected(expected);
  const before = await fs.lstat(expected, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_FILE_BYTES)) return;
  if (pathKey(await fs.realpath(expected)) !== pathKey(expected)) return;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(expected, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || !opened.ino ||
      opened.ino !== before.ino || opened.size !== before.size ||
      pathKey(await fs.realpath(expected)) !== pathKey(expected)) return;
    const size = Number(opened.size);
    // Account for invalid UTF-8, binary data and partial/failed reads too.
    if (!reserve(size)) return;
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (after.nlink !== 1n || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || bytes.includes(0)) return;
    return UTF8_DECODER.decode(bytes);
  } finally {
    await handle.close();
  }
}

function mergeContextRanges(indices: number[], contextLines: number, totalLines: number): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of indices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(totalLines - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }
  return ranges;
}

function buildNoResultsText(options: {
  mode: 'content' | 'path';
  rawQuery: string;
  scopeDisplay: string;
  isSingleFile: boolean;
  isRegex: boolean;
  caseSensitive: boolean;
  includePattern?: string;
  scannedFiles: number;
  filteredOutAll: boolean;
  skippedFiles: number;
  globNote?: string;
}): string {
  const parts: string[] = [
    `未找到匹配项。（范围：${options.scopeDisplay || '.'}，已扫描 ${options.scannedFiles} 个文件${options.skippedFiles > 0 ? `，跳过 ${options.skippedFiles} 个二进制/超大/不可读文件` : ''}）`,
  ];
  const hints: string[] = [];
  if (options.filteredOutAll && options.includePattern) {
    hints.push(`includePattern "${options.includePattern}" 未匹配到范围内的任何文件，请放宽或移除 includePattern`);
  }
  if (options.caseSensitive) {
    hints.push('当前区分大小写（caseSensitive: true），可改为 false 重试');
  }
  if (!options.isRegex && /[\\|[\]()^$]/.test(options.rawQuery) && options.mode === 'content') {
    hints.push('查询包含正则元字符但 isRegex 为 false，如需正则匹配请设 isRegex: true');
  }
  if (options.isRegex && options.mode === 'content') {
    hints.push('如只需字面匹配，可设 isRegex: false');
  }
  if (options.isSingleFile) {
    hints.push('当前仅搜索了单个文件；若目标符号可能在其他文件，可省略 path 或改传目录路径');
  } else if (options.mode === 'content') {
    hints.push('可尝试缩短关键词、改用 mode: "path" 按文件名查找，或用 list_files / read_outline 查看结构');
  } else {
    hints.push('可尝试使用通配符（如 "*.js"）或较短的路径片段，或用 list_files 浏览目录');
  }
  if (options.globNote) parts.push(options.globNote);
  if (hints.length) parts.push(`建议：${hints.join('；')}。`);
  return parts.join('\n');
}

export async function executeWorkspaceSearch(
  ctx: WorkspaceToolContext,
  params: SearchParams,
  deps: {
    toolCallId: string;
    signal?: AbortSignal;
    ensureActive: (signal?: AbortSignal) => void;
    resolve: ResolveTargetFn;
    maxTotalReadBytes?: number;
    timeBudgetMs?: number;
    optimizations?: SearchOptimizationFlags;
  },
): Promise<SearchExecutionResult> {
  const { toolCallId, signal, ensureActive, resolve } = deps;
  const optFastBoundaryRead = deps.optimizations?.fastBoundaryRead ?? true;
  const optFastLineScan = deps.optimizations?.fastLineScan ?? true;
  const optBoundedRetention = deps.optimizations?.boundedRetention ?? true;
  const maxTotalReadBytes = deps.maxTotalReadBytes ?? MAX_TOTAL_READ_BYTES;
  const timeBudgetMs = deps.timeBudgetMs ?? SEARCH_TIME_BUDGET_MS;
  const rawQuery = String(params.query);
  const mode = params.mode ?? 'content';
  const caseSensitive = Boolean(params.caseSensitive);
  const isRegex = Boolean(params.isRegex);
  const contextLines = Number(params.contextLines ?? 0);
  const maxResults = Number(params.maxResults ?? 50);
  const userIncludePattern = typeof params.includePattern === 'string' && params.includePattern.trim()
    ? params.includePattern.trim()
    : undefined;

  let regex: RegExp | undefined;
  if (isRegex) {
    if (hasUnsafeRegexPattern(rawQuery)) {
      throw new ToolExecutionError(
        'invalid_regex',
        '正则表达式存在嵌套量词或回溯风险，未执行。请简化正则表达式，或将 isRegex 设为 false 进行普通文本搜索。',
      );
    }
    try {
      regex = new RegExp(rawQuery, caseSensitive ? '' : 'i');
    } catch (err) {
      throw new ToolExecutionError(
        'invalid_regex',
        `正则表达式无效：${(err as Error).message}。如需按字面文本搜索，请将 isRegex 设为 false。`,
        { cause: err },
      );
    }
  }

  // Never trim params.path: preserve exact whitespace so beforeTool & resolve
  // enforce identical path/permission boundaries (e.g. trailing spaces rejected).
  const rawInput = typeof params.path === 'string' ? params.path : '';
  const textAttachment = ctx.attachments?.find(a => rawInput === `attachment:${a.id}` && a.kind === 'text');
  const folderAttachmentRoot = ctx.attachments?.find(a => rawInput === `attachment:${a.id}` && a.kind === 'folder');

  let resource: ResolvedResource;
  let targetKind: NonNullable<ToolResultDetails['targetKind']>;
  let globFromPath: string | undefined;
  let globNote: string | undefined;

  // Never widen scope: if path contains glob magic, split static prefix and run
  // the exact same resolve(..., { directory: true }) boundary check on it.
  const splitGlob = !textAttachment && !folderAttachmentRoot ? splitGlobPath(rawInput) : null;

  try {
    if (splitGlob) {
      resource = await resolve(splitGlob.staticPrefix, { directory: true }, toolCallId, signal);
      targetKind = 'glob_scoped';
      globFromPath = splitGlob.globPattern;
      globNote = `[提示：path 中的通配符已按目录 "${splitGlob.staticPrefix || '.'}" + 过滤 "${splitGlob.globPattern}" 执行；下次建议分填 path 与 includePattern。]`;
    } else if (
      !rawInput ||
      rawInput === '.' ||
      rawInput === './' ||
      rawInput === '.\\' ||
      /[\\/]$/.test(rawInput) ||
      isDriveRoot(rawInput) ||
      Boolean(folderAttachmentRoot)
    ) {
      resource = await resolve(rawInput, { directory: true }, toolCallId, signal);
      targetKind = resource.attachment ? 'attachment_folder' : 'directory';
    } else if (textAttachment) {
      resource = await resolve(rawInput, { directory: false }, toolCallId, signal);
      targetKind = 'attachment_text';
    } else {
      // Unified file/directory resolution:
      // Try file first so external absolute files never fail workspaceBoundary(isDirectory),
      // and protected roots / traversal / ENOENT still fail immediately before any fallback.
      try {
        resource = await resolve(rawInput, { directory: false }, toolCallId, signal);
        targetKind = resource.attachment?.kind === 'text' ? 'attachment_text' : 'file';
      } catch (fileErr) {
        if (
          !isWorkspaceAccessError(fileErr) &&
          !isAbortError(fileErr) &&
          fileErr instanceof Error &&
          fileErr.message === '路径不是普通文件。'
        ) {
          resource = await resolve(rawInput, { directory: true }, toolCallId, signal);
          targetKind = resource.attachment ? 'attachment_folder' : 'directory';
        } else {
          throw fileErr;
        }
      }
    }
  } catch (err) {
    throw formatActionableToolError('search', err);
  }

  const isSingleFile = targetKind === 'file' || targetKind === 'attachment_text';
  const scopeRelative = isSingleFile ? path.posix.dirname(resource.relative.replaceAll('\\', '/')) : resource.relative;
  const scopeDisplay = resource.displayPath || '.';

  const startedAt = Date.now();
  let timedOut = false;
  const pathFilter = globFromPath ? compileGlobToRegExp(globFromPath) : undefined;
  const entries = isSingleFile
    ? [resource.relative]
    : await walkWorkspaceFiles(resourceWorkspace(ctx, resource.root), resource.relative, MAX_SCAN_FILES);
  const reachedFileScanCap = !isSingleFile && entries.length >= MAX_SCAN_FILES;

  const needle = caseSensitive ? rawQuery : rawQuery.toLowerCase();
  const wordBoundaryRegex = !isRegex && /^[A-Za-z0-9_$]+$/.test(rawQuery)
    ? new RegExp(`\\b${escapeRegExpLiteral(rawQuery)}\\b`, caseSensitive ? '' : 'i')
    : undefined;

  const matchText = (line: string): boolean => {
    const bounded = line.length > MAX_LINE_SCAN_CHARS ? line.slice(0, MAX_LINE_SCAN_CHARS) : line;
    if (regex) return regex.test(bounded);
    return caseSensitive ? bounded.includes(needle) : bounded.toLowerCase().includes(needle);
  };

  // Apply includePattern and glob-from-path filters
  const candidates: Array<{ file: string; display: string; relToScope: string }> = [];
  for (const file of entries) {
    const display = isSingleFile ? resource.displayPath : childResource(resource, file);
    const relToScope = isSingleFile
      ? (display.split('/').pop() ?? display)
      : computeRelativeToScope(file, scopeRelative);
    if (pathFilter && !pathFilter.test(relToScope)) continue;
    if (userIncludePattern && !matchesIncludePattern(display, userIncludePattern, relToScope)) continue;
    candidates.push({ file, display, relToScope });
  }

  const filteredOutAll = entries.length > 0 && candidates.length === 0;

  if (mode === 'path') {
    const useGlobQuery = !isRegex && hasGlobMagic(rawQuery);
    const scored: Array<{ display: string; score: number }> = [];
    let inspected = 0;
    for (const candidate of candidates) {
      ensureActive(signal);
      if (!isSingleFile && inspected % 25 === 0 && Date.now()-startedAt > timeBudgetMs) {
        timedOut = true;
        break;
      }
      inspected++;
      const matched = useGlobQuery
        ? (matchesIncludePattern(candidate.display, rawQuery, candidate.relToScope, caseSensitive) || matchText(candidate.display))
        : (matchText(candidate.display) || matchText(candidate.relToScope));
      if (!matched) continue;
      if (!isSingleFile) {
        try { await resolveResource(ctx, candidate.display); } catch { continue; }
      }

      const base = candidate.display.split('/').pop() ?? candidate.display;
      const cmpBase = caseSensitive ? base : base.toLowerCase();
      let score = filePriorityBonus(candidate.display);
      if (cmpBase === needle) score += 30;
      else if (cmpBase.startsWith(needle)) score += 18;
      else if (cmpBase.includes(needle)) score += 10;
      else score += 4;
      scored.push({ display: candidate.display, score });
    }

    scored.sort((a, b) => b.score - a.score || a.display.localeCompare(b.display));
    const truncated = scored.length > maxResults || reachedFileScanCap || timedOut;
    const shown = scored.slice(0, maxResults).map(item => item.display);

    if (!shown.length) {
      return {
        text: buildNoResultsText({
          mode: 'path',
          rawQuery,
          scopeDisplay,
          isSingleFile,
          isRegex,
          caseSensitive,
          includePattern: userIncludePattern ?? globFromPath,
          scannedFiles: inspected,
          filteredOutAll,
          skippedFiles: 0,
          globNote,
        }) + (truncated ? '\n[路径搜索已截断，仍有未扫描的文件。]' : ''),
        details: {
          code: 'no_results',
          empty: true,
          matchCount: 0,
          matchedFiles: 0,
          scannedFiles: inspected,
          skippedFiles: 0,
          truncated,
          targetKind,
        },
        observedLines: [],
      };
    }

    const lines = [...shown];
    if (globNote) lines.push(globNote);
    if (truncated) {
      lines.push(`[路径搜索已截断：显示 ${shown.length} / ${scored.length} 条结果（扫描 ${inspected} 个文件）；请缩小 path 或细化查询。]`);
    }
    return {
      text: lines.join('\n'),
      details: {
        code: 'ok',
        empty: false,
        matchCount: shown.length,
        matchedFiles: shown.length,
        scannedFiles: inspected,
        skippedFiles: 0,
        truncated,
        targetKind,
      },
      observedLines: [],
    };
  }

  // Content search
  let reachedReadBudget = false;
  let reachedMatchedFilesCap = false;
  let reachedRetentionCap = false;
  let totalReadBytes = 0;
  let totalRetainedChars = 0;
  let inspectedCandidates = 0;
  let scannedFiles = 0;
  let skippedFiles = 0;
  const groups: FileMatchGroup[] = [];

  const retainLimit = Math.min(maxResults, MAX_MATCHES_COLLECTED_PER_FILE);
  const precheck = optFastLineScan && !isRegex && !caseSensitive && /^[\x00-\x7f]+$/.test(rawQuery)
    ? new RegExp(escapeRegExpLiteral(rawQuery), 'i') : undefined;

  // Reuse a single validated workspaceBoundary for directory scans unless folder
  // attachments could rewrite displayPath for nested files inside resource.root.
  const hasFolderAttachments = Boolean(ctx.attachments?.some(a => a.kind === 'folder'));
  const useFastRead = optFastBoundaryRead && !isSingleFile && (!hasFolderAttachments || Boolean(resource.attachment));
  const cachedBoundary = useFastRead ? await workspaceBoundary(resourceWorkspace(ctx, resource.root)) : undefined;
  const privateRoot = isSingleFile ? '' : await canonicalPrivateRoot(ctx.dataDir);
  const reserve = (bytes: number) => {
    if (bytes > maxTotalReadBytes - totalReadBytes) {
      reachedReadBudget = true;
      return false;
    }
    totalReadBytes += bytes;
    return true;
  };

  const pushMatchGroup = (nextGroup: FileMatchGroup) => {
    if (groups.length < MAX_MATCHED_FILES_RETAINED && (!optBoundedRetention || totalRetainedChars + nextGroup.retainedChars <= MAX_RETAINED_CHARS || groups.length === 0)) {
      groups.push(nextGroup);
      totalRetainedChars += nextGroup.retainedChars;
      return;
    }
    if (groups.length >= MAX_MATCHED_FILES_RETAINED) reachedMatchedFilesCap = true;
    else reachedRetentionCap = true;

    // Evict lowest-scoring group(s) deterministically when the new file ranks strictly higher.
    let worstIdx = 0;
    for (let i = 1; i < groups.length; i++) {
      if (isWorseGroup(groups[i], groups[worstIdx])) worstIdx = i;
    }
    if (isWorseGroup(groups[worstIdx], nextGroup)) {
      totalRetainedChars -= groups[worstIdx].retainedChars;
      groups[worstIdx] = nextGroup;
      totalRetainedChars += nextGroup.retainedChars;
      if (optBoundedRetention) {
        while (groups.length > 1 && totalRetainedChars > MAX_RETAINED_CHARS) {
          let dropIdx = 0;
          for (let i = 1; i < groups.length; i++) {
            if (isWorseGroup(groups[i], groups[dropIdx])) dropIdx = i;
          }
          totalRetainedChars -= groups[dropIdx].retainedChars;
          groups.splice(dropIdx, 1);
          reachedRetentionCap = true;
        }
      }
    }
  };

  for (const candidate of candidates) {
    ensureActive(signal);
    inspectedCandidates++;
    if (!isSingleFile && inspectedCandidates % 25 === 0 && Date.now() - startedAt > timeBudgetMs) {
      timedOut = true;
      break;
    }
    if (!isSingleFile && totalReadBytes >= maxTotalReadBytes) {
      reachedReadBudget = true;
      break;
    }

    let text: string | undefined;
    try {
      if (isSingleFile) text = await readResourceText(ctx, resource);
      else if (cachedBoundary) text = await readCandidate(cachedBoundary, privateRoot, candidate.file, reserve);
      else {
        const resolved = await resolveResource(ctx, candidate.display);
        const boundary = await workspaceBoundary(resourceWorkspace(ctx, resolved.root));
        text = await readCandidate(boundary, privateRoot, resolved.relative, reserve);
      }
    } catch (error) {
      if (isSingleFile) throw formatActionableToolError('search', error);
    }
    ensureActive(signal);
    if (reachedReadBudget) break;
    if (text === undefined) { skippedFiles++; continue; }
    scannedFiles++;
    // Regex /i and lowercasing disagree on some Unicode characters. Only
    // apply the negative prefilter to ASCII; keep a single exact line matcher.
    if (optFastLineScan && !isRegex && (caseSensitive ? !text.includes(rawQuery)
      : precheck && !/[^\x00-\x7f]/.test(text) && !precheck.test(text))) continue;
    const lines = text.split(/\r?\n/);
    const matchIndices: number[] = [];
    let totalMatchesInFile = 0;
    let bestLineBonus = 0;

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!matchText(line)) continue;
      totalMatchesInFile++;
      if (matchIndices.length < retainLimit) {
        matchIndices.push(idx);
      }
      if (bestLineBonus < 20) {
        let lineBonus = 0;
        if (wordBoundaryRegex?.test(line)) lineBonus += 8;
        if (isDefinitionLikeLine(line)) lineBonus += 12;
        if (lineBonus > bestLineBonus) bestLineBonus = lineBonus;
      }
    }

    if (matchIndices.length > 0) {
      const score = filePriorityBonus(candidate.display) + bestLineBonus + Math.min(totalMatchesInFile, 10) * 0.5;
      const retainedLines = new Map<number, string>();
      const neededRanges = mergeContextRanges(matchIndices, contextLines, lines.length);
      let retainedChars = 0;
      for (const range of neededRanges) {
        for (let ln = range.start; ln <= range.end; ln++) {
          const val = retainLineForDisplay(lines[ln], optBoundedRetention);
          retainedLines.set(ln, val);
          retainedChars += val.length;
        }
      }
      pushMatchGroup({
        file: candidate.file,
        display: candidate.display,
        totalLines: lines.length,
        retainedLines,
        retainedChars,
        matchIndices,
        totalMatchesInFile,
        score,
      });
    }
  }

  if (!groups.length) {
    const emptyTruncated = timedOut || reachedFileScanCap || reachedReadBudget;
    let noResultsText = buildNoResultsText({
      mode: 'content',
      rawQuery,
      scopeDisplay,
      isSingleFile,
      isRegex,
      caseSensitive,
      includePattern: userIncludePattern ?? globFromPath,
      scannedFiles,
      filteredOutAll,
      skippedFiles,
      globNote,
    });
    if (emptyTruncated) {
      const budgetNote = reachedReadBudget
        ? `累计读取达到上限（${Math.round(maxTotalReadBytes / (1024 * 1024))} MiB）`
        : timedOut
          ? '达到单次搜索时间预算'
          : `达到扫描上限 ${MAX_SCAN_FILES} 文件`;
      noResultsText += `\n[注意：搜索因${budgetNote}提前终止，可能存在未扫描文件；请缩小 path 或添加 includePattern。]`;
    }
    return {
      text: noResultsText,
      details: {
        code: 'no_results',
        empty: true,
        matchCount: 0,
        matchedFiles: 0,
        scannedFiles,
        skippedFiles,
        truncated: emptyTruncated,
        targetKind,
      },
      observedLines: [],
    };
  }

  // Rank matched files by relevance (deterministic tie-break by displayPath)
  groups.sort((a, b) => b.score - a.score || a.display.localeCompare(b.display));

  const perFileCap = isSingleFile || groups.length <= 1
    ? maxResults
    : Math.min(maxResults, Math.max(6, Math.ceil(maxResults / 2)));

  const blocks: string[] = [];
  const observedLines: SearchObservedLine[] = [];
  const canObserve = Boolean(ctx.observeSource && resource.inWorkspace && !resource.attachment);
  let renderedMatches = 0;
  let matchedFilesShown = 0;
  let totalMatchesFound = groups.reduce((acc, g) => acc + g.totalMatchesInFile, 0);
  let truncatedByQuota = false;
  let clippedLine = false;
  let currentOffset = 0;

  const pushBlock = (blockText: string, lineRecords: Array<{ file: string; number: number; line: string; rendered: string; relOffset: number; complete: boolean }>) => {
    const prefixSep = blocks.length > 0 ? 1 : 0; // '\n'
    const baseOffset = currentOffset + prefixSep;
    blocks.push(blockText);
    if (canObserve && baseOffset < ctx.maxResultChars) {
      for (const rec of lineRecords) {
        observedLines.push({
          file: rec.file,
          number: rec.number,
          line: rec.line,
          rendered: rec.rendered,
          offset: baseOffset + rec.relOffset,
          complete: rec.complete,
        });
      }
    }
    currentOffset = baseOffset + blockText.length;
  };

  for (const group of groups) {
    const remaining = maxResults - renderedMatches;
    if (remaining <= 0) {
      truncatedByQuota = true;
      break;
    }

    const takeCount = Math.min(remaining, perFileCap, group.matchIndices.length);
    const chosenIndices = group.matchIndices.slice(0, takeCount);
    const hiddenInFile = group.totalMatchesInFile - chosenIndices.length;
    if (hiddenInFile > 0) truncatedByQuota = true;

    matchedFilesShown++;
    renderedMatches += chosenIndices.length;

    const chosenSet = new Set(chosenIndices);
    const ranges = mergeContextRanges(chosenIndices, contextLines, group.totalLines);
    const renderedParts: string[] = [];
    const lineRecords: Array<{ file: string; number: number; line: string; rendered: string; relOffset: number; complete: boolean }> = [];
    let relOffset = 0;

    for (let r = 0; r < ranges.length; r++) {
      if (r > 0 && contextLines > 0) {
        if (renderedParts.length > 0) relOffset += 1;
        renderedParts.push('--');
        relOffset += 2;
      }
      const range = ranges[r];
      for (let lineIdx = range.start; lineIdx <= range.end; lineIdx++) {
        const rawLine = group.retainedLines.get(lineIdx) ?? '';
        const complete = rawLine.length <= MAX_DISPLAY_LINE_CHARS;
        if (!complete) clippedLine = true;
        const snippet = complete ? rawLine : rawLine.slice(0, MAX_DISPLAY_LINE_CHARS);
        const sep = chosenSet.has(lineIdx) ? ':' : '-';
        const rendered = `${group.display}:${lineIdx + 1}${sep} ${snippet}`;
        if (renderedParts.length > 0) relOffset += 1;
        lineRecords.push({
          file: group.file,
          number: lineIdx + 1,
          line: rawLine,
          rendered,
          relOffset,
          complete,
        });
        renderedParts.push(rendered);
        relOffset += rendered.length;
      }
    }

    if (hiddenInFile > 0) {
      const note = `... (${group.display} 另有 ${hiddenInFile} 处匹配；可指定 path: "${group.display}" 查看全部)`;
      renderedParts.push(note);
    }

    pushBlock(renderedParts.join('\n'), lineRecords);
  }

  const truncated = clippedLine || truncatedByQuota || timedOut || reachedFileScanCap || reachedReadBudget || reachedMatchedFilesCap || reachedRetentionCap;
  if (globNote) blocks.push(globNote);
  if (truncated) {
    const reasons: string[] = [];
    if (clippedLine) reasons.push('长行仅显示前 300 个字符，匹配内容可能位于省略部分');
    if (truncatedByQuota) reasons.push(`显示 ${renderedMatches}/${totalMatchesFound} 处匹配（${matchedFilesShown}/${groups.length} 个文件）`);
    if (reachedMatchedFilesCap) reasons.push(`命中文件超过保留上限 ${MAX_MATCHED_FILES_RETAINED}`);
    if (reachedRetentionCap) reasons.push('命中文本达到内存保留上限');
    if (reachedReadBudget) reasons.push(`达到累计读取上限（${Math.max(1, Math.round(maxTotalReadBytes / (1024 * 1024)))} MiB）`);
    if (reachedFileScanCap) reasons.push(`达到扫描上限 ${MAX_SCAN_FILES} 文件`);
    if (timedOut) reasons.push('达到单次搜索时间预算');
    blocks.push(`[搜索达到上限：${reasons.join('，')}；请缩小 path 或添加 includePattern。]`);
  }

  return {
    text: blocks.join('\n'),
    details: {
      code: 'ok',
      empty: false,
      matchCount: renderedMatches,
      matchedFiles: matchedFilesShown,
      scannedFiles,
      skippedFiles,
      truncated,
      targetKind,
    },
    observedLines,
  };
}
