import path from 'node:path';
import type { WorkspaceContext } from '../../core/workspace-context.js';
import type { ResourceContext } from '../../core/resources.js';
import { WorkspaceSymbolCache, type CodeSymbol, type FileSymbolIndex } from './symbol-index.js';

/**
 * Clean-room TypeScript Repository Map with cross-file dependency graph and
 * Personalized PageRank ranking.
 * Concept reference: Aider Repo Map (Aider-AI/aider, Apache-2.0) — original
 * implementation tailored to LocalCode's zero-dependency workspace boundary.
 */

export interface DependencyEdge {
  from: string;
  to: string;
  weight: number;
  kind: 'import' | 'symbol_ref';
}

export interface DependencyGraph {
  files: Map<string, FileSymbolIndex>;
  outgoing: Map<string, Map<string, number>>;
  incoming: Map<string, Map<string, number>>;
  edges: DependencyEdge[];
}

export interface RankedFile {
  path: string;
  score: number;
  index: FileSymbolIndex;
  imports: string[];
  importedBy: string[];
}

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs'];

function normalizePosix(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\/+/, '');
}

function resolveRelativeImport(
  fromPath: string,
  specifier: string,
  knownPaths: ReadonlyMap<string, string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.posix.dirname(normalizePosix(fromPath));
  const rawJoined = path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, specifier));
  const normalized = normalizePosix(rawJoined);
  const candidates = new Set<string>([normalized]);

  // ESM TypeScript imports often write `./foo.js` pointing to `./foo.ts`
  if (/\.(?:mjs|cjs|js|jsx)$/i.test(normalized)) {
    const stem = normalized.replace(/\.(?:mjs|cjs|js|jsx)$/i, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      candidates.add(`${stem}${ext}`);
    }
  } else {
    for (const ext of RESOLVE_EXTENSIONS) {
      candidates.add(`${normalized}${ext}`);
      candidates.add(`${normalized}/index${ext}`);
    }
    candidates.add(`${normalized}/__init__.py`);
  }

  for (const cand of candidates) {
    const exact = knownPaths.get(cand.toLowerCase());
    if (exact && exact !== fromPath) return exact;
  }
  return null;
}

function addWeightedEdge(
  outgoing: Map<string, Map<string, number>>,
  incoming: Map<string, Map<string, number>>,
  edges: DependencyEdge[],
  from: string,
  to: string,
  weight: number,
  kind: 'import' | 'symbol_ref',
): void {
  if (from === to || weight <= 0) return;
  const outMap = outgoing.get(from) ?? new Map<string, number>();
  outMap.set(to, (outMap.get(to) ?? 0) + weight);
  outgoing.set(from, outMap);

  const inMap = incoming.get(to) ?? new Map<string, number>();
  inMap.set(from, (inMap.get(from) ?? 0) + weight);
  incoming.set(to, inMap);

  edges.push({ from, to, weight, kind });
}

export function buildDependencyGraph(indexedFiles: FileSymbolIndex[]): DependencyGraph {
  const files = new Map<string, FileSymbolIndex>();
  const knownLower = new Map<string, string>();
  const outgoing = new Map<string, Map<string, number>>();
  const incoming = new Map<string, Map<string, number>>();
  const edges: DependencyEdge[] = [];

  for (const file of indexedFiles) {
    files.set(file.path, file);
    knownLower.set(file.path.toLowerCase(), file.path);
    outgoing.set(file.path, new Map());
    incoming.set(file.path, new Map());
  }

  // 1. Explicit import/require edges (highest signal, weight = 3.0)
  for (const file of indexedFiles) {
    const seenTargets = new Set<string>();
    for (const spec of file.imports) {
      const target = resolveRelativeImport(file.path, spec, knownLower);
      if (target && !seenTargets.has(target)) {
        seenTargets.add(target);
        addWeightedEdge(outgoing, incoming, edges, file.path, target, 3.0, 'import');
      }
    }
  }

  // 2. Symbol definition -> reference edges weighted by inverse definition frequency
  const symbolDefiners = new Map<string, Set<string>>();
  for (const file of indexedFiles) {
    for (const sym of file.symbols) {
      if (sym.kind === 'heading' || sym.kind === 'key') continue;
      if (sym.name.length < 3) continue;
      const set = symbolDefiners.get(sym.name) ?? new Set<string>();
      set.add(file.path);
      symbolDefiners.set(sym.name, set);
    }
    for (const exp of file.exports) {
      if (exp.length < 3) continue;
      const set = symbolDefiners.get(exp) ?? new Set<string>();
      set.add(file.path);
      symbolDefiners.set(exp, set);
    }
  }

  for (const file of indexedFiles) {
    const refWeights = new Map<string, number>();
    for (const ref of file.references) {
      const definers = symbolDefiners.get(ref);
      if (!definers || definers.size === 0 || definers.size > 6) continue;
      const idfWeight = 1.0 / definers.size;
      for (const target of definers) {
        if (target === file.path) continue;
        refWeights.set(target, (refWeights.get(target) ?? 0) + idfWeight);
      }
    }
    for (const [target, weight] of refWeights) {
      // Cap total symbol-reference weight per pair so explicit imports stay prominent
      addWeightedEdge(outgoing, incoming, edges, file.path, target, Math.min(weight, 4.0), 'symbol_ref');
    }
  }

  return { files, outgoing, incoming, edges };
}

export interface PageRankOptions {
  focusFiles?: string[];
  queryTerms?: string[];
  damping?: number;
  iterations?: number;
}

export function rankFilesWithPageRank(graph: DependencyGraph, options: PageRankOptions = {}): RankedFile[] {
  const nodes = [...graph.files.keys()].sort();
  const n = nodes.length;
  if (n === 0) return [];

  const damping = options.damping ?? 0.85;
  const iterations = options.iterations ?? 20;
  const focusSet = new Set((options.focusFiles ?? []).map(f => normalizePosix(f).toLowerCase()));
  const queryTerms = (options.queryTerms ?? [])
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length >= 2);

  // Build personalization vector
  const personal = new Map<string, number>();
  let personalSum = 0;
  for (const node of nodes) {
    const index = graph.files.get(node)!;
    let weight = 1.0;
    const lowerPath = node.toLowerCase();
    if (focusSet.has(lowerPath)) weight += 6.0;
    if (queryTerms.length) {
      let termHits = 0;
      for (const term of queryTerms) {
        if (lowerPath.includes(term)) termHits += 2;
        if (index.symbols.some(s => s.name.toLowerCase().includes(term))) termHits += 3;
      }
      weight += Math.min(termHits, 12);
    }
    if (/(^|\/)(test|tests|__tests__|spec|fixtures)\/|\.(test|spec)\./.test(lowerPath)) {
      weight *= 0.45;
    }
    personal.set(node, weight);
    personalSum += weight;
  }
  for (const node of nodes) {
    personal.set(node, personal.get(node)! / personalSum);
  }

  // Initialize ranks to personalization vector
  let ranks = new Map<string, number>();
  for (const node of nodes) ranks.set(node, personal.get(node)!);

  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>();
    for (const node of nodes) {
      next.set(node, (1 - damping) * personal.get(node)!);
    }

    let danglingMass = 0;
    for (const node of nodes) {
      const rank = ranks.get(node)!;
      const outMap = graph.outgoing.get(node);
      if (!outMap || outMap.size === 0) {
        danglingMass += rank;
        continue;
      }
      let outTotal = 0;
      for (const w of outMap.values()) outTotal += w;
      if (outTotal <= 0) {
        danglingMass += rank;
        continue;
      }
      for (const [target, w] of outMap) {
        next.set(target, next.get(target)! + damping * rank * (w / outTotal));
      }
    }

    if (danglingMass > 0) {
      for (const node of nodes) {
        next.set(node, next.get(node)! + damping * danglingMass * personal.get(node)!);
      }
    }
    ranks = next;
  }

  return nodes
    .map(node => ({
      path: node,
      score: ranks.get(node) ?? 0,
      index: graph.files.get(node)!,
      imports: [...(graph.outgoing.get(node)?.keys() ?? [])].sort(),
      importedBy: [...(graph.incoming.get(node)?.keys() ?? [])].sort(),
    }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

function summarizeSymbols(symbols: CodeSymbol[], maxSymbols: number): string {
  const priority: Record<CodeSymbol['kind'], number> = {
    class: 5,
    interface: 4,
    function: 4,
    export: 3,
    type: 3,
    enum: 3,
    method: 2,
    const: 1,
    heading: 1,
    key: 1,
  };

  const selected = [...symbols]
    .sort((a, b) => {
      const expDiff = Number(b.exported) - Number(a.exported);
      if (expDiff !== 0) return expDiff;
      const kindDiff = priority[b.kind] - priority[a.kind];
      if (kindDiff !== 0) return kindDiff;
      return a.line - b.line;
    })
    .slice(0, maxSymbols)
    .sort((a, b) => a.line - b.line);

  return selected
    .map(s => (s.parent ? `${s.parent}.${s.name}:L${s.line}` : `${s.name}:L${s.line}`))
    .join(', ');
}

export interface RankedRepoMapOptions {
  scopePath?: string;
  budgetChars?: number;
  maxFiles?: number;
  focusFiles?: string[];
  queryTerms?: string[];
  cache?: WorkspaceSymbolCache;
  signal?: AbortSignal;
}

/**
 * Generates a budgeted, dependency-aware `<project-map>` combining top
 * PageRank-ranked files, key symbols with 1-based line numbers, and import edges.
 */
export async function buildRankedRepoMap(
  ctx: WorkspaceContext & { attachments?: ResourceContext['attachments'] },
  options: RankedRepoMapOptions = {},
): Promise<string> {
  if (!ctx.projectPath) return '';
  options.signal?.throwIfAborted();
  const budget = Math.max(0, options.budgetChars ?? 1800);
  if (budget < 120) return '';
  const cache = options.cache ?? new WorkspaceSymbolCache();

  try {
    const indexed = await cache.indexWorkspace(ctx, {
      scopePath: options.scopePath ?? '',
      maxFiles: options.maxFiles ?? 250,
      signal: options.signal,
    });
    if (!indexed.length) return '';

    const graph = buildDependencyGraph(indexed);
    const ranked = rankFilesWithPageRank(graph, {
      focusFiles: options.focusFiles,
      queryTerms: options.queryTerms,
    });

    const header = `<project-map note="按依赖关系与符号中心度排序的仓库地图（自动忽略构建与受保护目录）。用 read_outline / read_file 查看细节。">`;
    const footer = `</project-map>`;
    const reserved = header.length + footer.length + 4;
    const bodyBudget = Math.max(0, budget - reserved);

    const lines: string[] = [];
    let usedChars = 0;
    let shownFiles = 0;

    for (const item of ranked) {
      const symText = summarizeSymbols(item.index.symbols, 6);
      const depText = item.imports.length
        ? ` -> ${item.imports.slice(0, 3).join(', ')}${item.imports.length > 3 ? ` (+${item.imports.length - 3})` : ''}`
        : '';
      const entry = `${item.path} (${item.index.lineCount}L)${symText ? `: ${symText}` : ''}${depText}`;
      const projected = usedChars + entry.length + (lines.length ? 1 : 0);
      if (projected > bodyBudget) {
        let remaining = ranked.length - shownFiles;
        let tail = `（其余 ${remaining} 个文件因预算省略，可用 list_files / search 查看）`;
        while (lines.length > 0 && usedChars + tail.length + 1 > bodyBudget) {
          const popped = lines.pop()!;
          shownFiles = Math.max(0, shownFiles - 1);
          remaining = ranked.length - shownFiles;
          tail = `（其余 ${remaining} 个文件因预算省略，可用 list_files / search 查看）`;
          usedChars = Math.max(0, usedChars - popped.length - (lines.length ? 1 : 0));
        }
        if (usedChars + tail.length + (lines.length ? 1 : 0) <= bodyBudget) {
          lines.push(tail);
        }
        break;
      }
      lines.push(entry);
      usedChars = projected;
      shownFiles++;
    }

    if (!lines.length) return '';
    return `${header}\n${lines.join('\n')}\n${footer}`;
  } catch {
    options.signal?.throwIfAborted();
    return '';
  }
}
