import path from 'node:path';
import type { WorkspaceContext } from '../../core/workspace-context.js';
import { readResourceText, resolveResource, type ResourceContext } from '../../core/resources.js';
import { buildDependencyGraph, rankFilesWithPageRank, type RankedFile } from './repo-map.js';
import { WorkspaceSymbolCache, type CodeSymbol, type FileSymbolIndex } from './symbol-index.js';

export interface RetrievedSnippet {
  file: string;
  startLine: number;
  endLine: number;
  symbolName?: string;
  score: number;
  content: string;
}

export interface HierarchicalRetrievalResult {
  query: string;
  terms: string[];
  totalFilesIndexed: number;
  selectedFiles: Array<{
    path: string;
    score: number;
    imports: string[];
    importedBy: string[];
    matchedSymbols: string[];
  }>;
  snippets: RetrievedSnippet[];
  formatted: string;
}

export interface HierarchicalRetrievalOptions {
  scopePath?: string;
  focusFiles?: string[];
  maxFiles?: number;
  topFiles?: number;
  budgetChars?: number;
  cache?: WorkspaceSymbolCache;
  signal?: AbortSignal;
}

const QUERY_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'where', 'what', 'when', 'how', 'does',
  'into', 'about', 'code', 'file', 'files', 'function', 'class', 'method', 'return', 'const',
  '如何', '哪里', '什么', '实现', '定义', '文件', '代码', '逻辑', '相关', '处理',
]);

export function extractQueryTerms(query: string): string[] {
  const raw = query.match(/[A-Za-z_][A-Za-z0-9_$-]*|[\u4e00-\u9fa5]{2,}/g) ?? [];
  const expanded: string[] = [];
  for (const token of raw) {
    const lower = token.toLowerCase();
    if (lower.length >= 2 && !QUERY_STOP_WORDS.has(lower)) {
      expanded.push(lower);
    }
    // Also split camelCase / snake_case identifiers into sub-terms for recall
    const subParts = token
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[_\-\s]+/)
      .map(s => s.toLowerCase())
      .filter(s => s.length >= 3 && !QUERY_STOP_WORDS.has(s));
    for (const sub of subParts) {
      if (sub !== lower) expanded.push(sub);
    }
  }
  return [...new Set(expanded)].slice(0, 12);
}

/**
 * Compresses a code span `[startLine..endLine]` (1-based inclusive) to fit within
 * `maxLines` while preserving the symbol header, highlighted matching lines,
 * and immediate context, folding skipped middle lines with explicit line counts.
 */
export function compressCodeSpan(
  lines: string[],
  startLine: number,
  endLine: number,
  highlightLines: ReadonlySet<number>,
  maxLines = 24,
): string {
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, Math.max(clampedStart, endLine));
  const spanLen = clampedEnd - clampedStart + 1;

  if (spanLen <= maxLines) {
    const out: string[] = [];
    for (let ln = clampedStart; ln <= clampedEnd; ln++) {
      out.push(`${ln}: ${lines[ln - 1].slice(0, 220)}`);
    }
    return out.join('\n');
  }

  const keep = new Set<number>();
  // Always keep first 3 lines (signature) and last line (closing brace)
  for (let ln = clampedStart; ln < clampedStart + 3 && ln <= clampedEnd; ln++) keep.add(ln);
  keep.add(clampedEnd);

  // Keep highlighted lines + 1 line of surrounding context
  for (const hl of highlightLines) {
    if (hl < clampedStart || hl > clampedEnd) continue;
    for (let ln = Math.max(clampedStart, hl - 1); ln <= Math.min(clampedEnd, hl + 1); ln++) {
      keep.add(ln);
    }
  }

  const ordered = [...keep].sort((a, b) => a - b).slice(0, maxLines);
  const out: string[] = [];
  let prev = clampedStart - 1;
  for (const ln of ordered) {
    if (ln > prev + 1 && prev >= clampedStart) {
      out.push(`  ... (省略 ${ln - prev - 1} 行)`);
    }
    out.push(`${ln}: ${lines[ln - 1].slice(0, 220)}`);
    prev = ln;
  }
  if (prev < clampedEnd) {
    out.push(`  ... (省略后续 ${clampedEnd - prev} 行)`);
  }
  return out.join('\n');
}

/**
 * Packs prioritized sections into a strict character budget.
 */
export function packBudgetedContext(sections: Array<{ priority: number; text: string }>, budgetChars: number): string {
  const sorted = [...sections].sort((a, b) => b.priority - a.priority);
  const chosen: string[] = [];
  let used = 0;

  for (const section of sorted) {
    const sep = chosen.length ? 2 : 0; // '\n\n'
    if (used + sep + section.text.length <= budgetChars) {
      chosen.push(section.text);
      used += sep + section.text.length;
    } else if (chosen.length === 0 && budgetChars > 40) {
      chosen.push(section.text.slice(0, budgetChars - 20) + '\n...[已按预算截断]');
      break;
    }
  }
  return chosen.join('\n\n');
}

function scoreSymbolForTerms(sym: CodeSymbol, terms: string[]): number {
  if (!terms.length) return sym.exported ? 2 : 1;
  const nameLower = sym.name.toLowerCase();
  const rawLower = sym.rawLine.toLowerCase();
  const parentLower = sym.parent?.toLowerCase() ?? '';
  let score = 0;
  for (const term of terms) {
    if (nameLower === term) score += 20;
    else if (nameLower.includes(term)) score += 12;
    else if (parentLower.includes(term)) score += 5;
    else if (rawLower.includes(term)) score += 6;
  }
  if (sym.exported) score += 2;
  return score;
}

/**
 * Three-tier hierarchical codebase retrieval:
 *   Tier 1: File localization via Personalized PageRank + symbol/path matching + 1-hop graph neighbors
 *   Tier 2: Symbol-level narrowing (selecting matching symbol spans `[startLine..endLine]`)
 *   Tier 3: Budgeted snippet compression & packing with exact `path:line` anchors
 */
export async function retrieveCodeContext(
  ctx: WorkspaceContext & { attachments?: ResourceContext['attachments'] },
  query: string,
  options: HierarchicalRetrievalOptions = {},
): Promise<HierarchicalRetrievalResult> {
  const terms = extractQueryTerms(query);
  const scopePath = options.scopePath ?? '';
  const topFiles = options.topFiles ?? 6;
  const budgetChars = Math.max(0, options.budgetChars ?? 3000);
  const cache = options.cache ?? new WorkspaceSymbolCache();

  const indexed = await cache.indexWorkspace(ctx, {
    scopePath,
    maxFiles: options.maxFiles ?? 200,
    signal: options.signal,
  });

  if (!indexed.length) {
    return {
      query,
      terms,
      totalFilesIndexed: 0,
      selectedFiles: [],
      snippets: [],
      formatted: `探索问题：${query}\n扫描范围：${scopePath || '.'}（未发现可读取的源码文件）`.slice(0, budgetChars),
    };
  }

  // Tier 1: Dependency graph + Personalized PageRank + direct lexical scoring
  const graph = buildDependencyGraph(indexed);
  const prRanked = rankFilesWithPageRank(graph, {
    focusFiles: options.focusFiles,
    queryTerms: terms,
  });

  const maxPr = Math.max(...prRanked.map(r => r.score), 1e-6);
  const fileScores = new Map<string, { ranked: RankedFile; score: number; matchedSymbols: CodeSymbol[] }>();

  for (const item of prRanked) {
    const lowerPath = item.path.toLowerCase();
    let score = (item.score / maxPr) * 20;
    const matchedSymbols: CodeSymbol[] = [];

    for (const term of terms) {
      if (lowerPath.includes(term)) score += 10;
      if (item.index.references.some(r => r.toLowerCase().includes(term))) score += 4;
    }
    for (const sym of item.index.symbols) {
      const symScore = scoreSymbolForTerms(sym, terms);
      if (symScore > 2) {
        score += Math.min(symScore, 24);
        matchedSymbols.push(sym);
      }
    }
    fileScores.set(item.path, { ranked: item, score, matchedSymbols });
  }

  // Boost 1-hop dependency neighbors of top direct-hit files so cross-module callers/callees surface
  const directTop = [...fileScores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  for (const top of directTop) {
    if (top.score < 22) continue;
    for (const neighbor of [...top.ranked.imports, ...top.ranked.importedBy]) {
      const entry = fileScores.get(neighbor);
      if (entry) entry.score += 6;
    }
  }

  const chosen = [...fileScores.values()]
    .sort((a, b) => b.score - a.score || a.ranked.path.localeCompare(b.ranked.path))
    .slice(0, topFiles);

  // Tier 2 & Tier 3: Narrow to symbol spans and pack compressed snippets under budget
  const snippets: RetrievedSnippet[] = [];
  const root = await resolveResource(ctx, scopePath, { directory: true });

  for (const item of chosen) {
    options.signal?.throwIfAborted();
    const targetPath = root.attachment
      ? (item.ranked.path.startsWith('attachment:') ? item.ranked.path : `attachment:${root.attachment.id}/${item.ranked.path}`)
      : root.inWorkspace
        ? item.ranked.path
        : path.resolve(root.root, item.ranked.path);

    let text: string;
    try {
      const res = await resolveResource(ctx, targetPath, { directory: false });
      text = await readResourceText(ctx, res);
    } catch {
      continue;
    }

    const lines = text.split(/\r?\n/);
    const hitLines = new Set<number>();
    if (terms.length) {
      for (let i = 0; i < lines.length; i++) {
        const lowerLine = lines[i].toLowerCase();
        if (terms.some(t => lowerLine.includes(t))) {
          hitLines.add(i + 1);
        }
      }
    }

    // Pick top symbol spans in this file that match query terms or contain matched lines
    const candidateSymbols = item.ranked.index.symbols
      .map(sym => {
        let symScore = scoreSymbolForTerms(sym, terms);
        for (const hl of hitLines) {
          if (hl >= sym.line && hl <= sym.endLine) symScore += 8;
        }
        return { sym, symScore };
      })
      .filter(s => s.symScore > 0)
      .sort((a, b) => b.symScore - a.symScore || a.sym.line - b.sym.line)
      .slice(0, 3);

    if (candidateSymbols.length > 0) {
      for (const { sym, symScore } of candidateSymbols) {
        const spanEnd = Math.min(lines.length, Math.max(sym.endLine, sym.line + 4));
        const compressed = compressCodeSpan(lines, sym.line, spanEnd, hitLines, 16);
        const label = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
        snippets.push({
          file: item.ranked.path,
          startLine: sym.line,
          endLine: spanEnd,
          symbolName: label,
          score: item.score + symScore,
          content: `[${item.ranked.path}:${sym.line}-${spanEnd} (${label})]\n${compressed}`,
        });
      }
    } else if (hitLines.size > 0) {
      const firstHit = [...hitLines].sort((a, b) => a - b)[0];
      const startLine = Math.max(1, firstHit - 2);
      const endLine = Math.min(lines.length, firstHit + 8);
      const compressed = compressCodeSpan(lines, startLine, endLine, hitLines, 12);
      snippets.push({
        file: item.ranked.path,
        startLine,
        endLine,
        score: item.score,
        content: `[${item.ranked.path}:${startLine}-${endLine}]\n${compressed}`,
      });
    }
  }

  const headerLines: string[] = [
    `探索问题：${query}`,
    `扫描范围：${scopePath || '.'}（索引 ${indexed.length} 个文件）`,
  ];

  const fileSummaryLines = chosen.map(c => {
    const syms = c.matchedSymbols.slice(0, 4).map(s => `${s.parent ? `${s.parent}.` : ''}${s.name}:L${s.line}`);
    const deps = c.ranked.imports.slice(0, 3);
    const parts: string[] = [c.ranked.path];
    if (syms.length) parts.push(`符号[${syms.join(', ')}]`);
    if (deps.length) parts.push(`依赖->[${deps.join(', ')}]`);
    return `- ${parts.join(' | ')}`;
  });

  const sections: Array<{ priority: number; text: string }> = [
    { priority: 1000, text: `${headerLines.join('\n')}\n关键候选文件：\n${fileSummaryLines.join('\n')}` },
    ...snippets.map(s => ({ priority: s.score, text: s.content })),
  ];

  const formatted = packBudgetedContext(sections, budgetChars);

  return {
    query,
    terms,
    totalFilesIndexed: indexed.length,
    selectedFiles: chosen.map(c => ({
      path: c.ranked.path,
      score: c.score,
      imports: c.ranked.imports,
      importedBy: c.ranked.importedBy,
      matchedSymbols: c.matchedSymbols.map(s => (s.parent ? `${s.parent}.${s.name}` : s.name)),
    })),
    snippets,
    formatted,
  };
}

export type { FileSymbolIndex };
