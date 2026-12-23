import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkspaceContext } from '../../core/workspace-context.js';
import { readResourceText, resolveResource, resourceWorkspace, type ResourceContext } from '../../core/resources.js';
import { walkWorkspaceFiles } from '../../core/workspace.js';

export type CodeLanguage = 'js' | 'ts' | 'python' | 'go' | 'rust' | 'markdown' | 'json' | 'other';

export type SymbolKind =
  | 'class'
  | 'method'
  | 'function'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  | 'export'
  | 'heading'
  | 'key';

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  parent?: string;
  exported: boolean;
  /** Trimmed raw source line (up to 160 chars) for exact read_outline rendering. */
  rawLine: string;
  /** Whether the full trimmed line fit within 160 chars (untruncated). */
  completeLine: boolean;
}

export interface FileSymbolIndex {
  path: string;
  language: CodeLanguage;
  lineCount: number;
  symbols: CodeSymbol[];
  imports: string[];
  exports: string[];
  references: string[];
}

export const OUTLINE_MAX_LINE_CHARS = 160;

export function detectLanguage(filePath: string): CodeLanguage {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return 'ts';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return 'js';
  if (ext === 'py' || ext === 'pyi') return 'python';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rust';
  if (ext === 'md' || ext === 'mdx') return 'markdown';
  if (ext === 'json' || ext === 'jsonc') return 'json';
  return 'other';
}

/**
 * Replace comments and string/template literal interiors with spaces while
 * preserving exact length and every newline so 1-based line numbers remain exact.
 */
export function maskCommentsAndStrings(text: string, language: CodeLanguage): string {
  if (language === 'markdown' || language === 'json' || language === 'other') return text;
  const out: string[] = [];
  const n = text.length;
  let i = 0;

  if (language === 'python') {
    while (i < n) {
      const c = text[i];
      if (c === '#') {
        while (i < n && text[i] !== '\n' && text[i] !== '\r') {
          out.push(' ');
          i++;
        }
        continue;
      }
      if ((c === '\'' || c === '"') && text[i + 1] === c && text[i + 2] === c) {
        const quote = c;
        out.push(quote, quote, quote);
        i += 3;
        while (i < n) {
          if (text[i] === '\\' && i + 1 < n) {
            out.push(' ', text[i + 1] === '\n' ? '\n' : ' ');
            i += 2;
            continue;
          }
          if (text[i] === quote && text[i + 1] === quote && text[i + 2] === quote) {
            out.push(quote, quote, quote);
            i += 3;
            break;
          }
          out.push(text[i] === '\n' || text[i] === '\r' ? text[i] : ' ');
          i++;
        }
        continue;
      }
      if (c === '\'' || c === '"') {
        const quote = c;
        out.push(quote);
        i++;
        while (i < n && text[i] !== '\n') {
          if (text[i] === '\\' && i + 1 < n) {
            out.push(' ', text[i + 1] === '\n' ? '\n' : ' ');
            i += 2;
            continue;
          }
          if (text[i] === quote) {
            out.push(quote);
            i++;
            break;
          }
          out.push(' ');
          i++;
        }
        continue;
      }
      out.push(c);
      i++;
    }
    return out.join('');
  }

  // C-like comment/string languages: js, ts, go, rust
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') {
        out.push(' ');
        i++;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(text[i] === '\n' || text[i] === '\r' ? text[i] : ' ');
        i++;
      }
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      const quote = c;
      out.push(quote);
      i++;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          out.push(' ', text[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          out.push(quote);
          i++;
          break;
        }
        if (quote !== '`' && text[i] === '\n') {
          out.push('\n');
          i++;
          break;
        }
        out.push(text[i] === '\n' || text[i] === '\r' ? text[i] : ' ');
        i++;
      }
      continue;
    }
    out.push(c);
    i++;
  }
  return out.join('');
}

const JS_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'finally', 'try',
  'return', 'throw', 'new', 'typeof', 'void', 'with', 'yield', 'await', 'super',
  'import', 'export', 'function', 'class', 'const', 'let', 'var', 'break', 'continue',
]);

function countBraces(line: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '{') open++;
    else if (line[i] === '}') close++;
  }
  return { open, close };
}

function findBraceEndLine(maskedLines: string[], startIndex: number): number {
  let depth = 0;
  let sawOpen = false;
  for (let i = startIndex; i < maskedLines.length; i++) {
    const line = maskedLines[i];
    for (let j = 0; j < line.length; j++) {
      if (line[j] === '{') {
        depth++;
        sawOpen = true;
      } else if (line[j] === '}') {
        depth--;
        if (sawOpen && depth <= 0) return i + 1;
      }
    }
    if (!sawOpen && i > startIndex + 3) return startIndex + 1;
  }
  return startIndex + 1;
}

function makeRawLine(originalLine: string): { rawLine: string; completeLine: boolean } {
  const trimmed = originalLine.trim();
  const completeLine = trimmed.length <= OUTLINE_MAX_LINE_CHARS;
  return { rawLine: trimmed.slice(0, OUTLINE_MAX_LINE_CHARS), completeLine };
}

const COMMON_STOP_IDENTIFIERS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return', 'throw',
  'try', 'catch', 'finally', 'const', 'let', 'var', 'function', 'class', 'extends', 'implements',
  'interface', 'type', 'enum', 'import', 'export', 'from', 'default', 'async', 'await', 'new',
  'this', 'super', 'true', 'false', 'null', 'undefined', 'void', 'typeof', 'instanceof', 'in', 'of',
  'public', 'private', 'protected', 'readonly', 'static', 'get', 'set', 'string', 'number', 'boolean',
  'unknown', 'never', 'any', 'object', 'Array', 'Map', 'Set', 'Promise', 'Error', 'Object', 'String',
  'Number', 'Boolean', 'Math', 'Date', 'JSON', 'RegExp', 'Buffer', 'console', 'process', 'module',
  'exports', 'require', 'length', 'push', 'map', 'filter', 'forEach', 'slice', 'split', 'join', 'trim',
  'toString', 'valueOf', 'constructor', 'prototype', 'def', 'self', 'None', 'True', 'False', 'pass',
  'func', 'struct', 'pub', 'fn', 'impl', 'trait', 'mut', 'match', 'use', 'mod', 'crate', 'Option', 'Result',
]);

function extractIdentifierReferences(maskedText: string, declaredNames: Set<string>): string[] {
  const counts = new Map<string, number>();
  for (const match of maskedText.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{2,48})\b/g)) {
    const id = match[1];
    if (COMMON_STOP_IDENTIFIERS.has(id) || declaredNames.has(id)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 80)
    .map(([id]) => id);
}

function extractJsTs(
  rawLines: string[],
  maskedLines: string[],
): { symbols: CodeSymbol[]; imports: string[]; exports: string[] } {
  const symbols: CodeSymbol[] = [];
  const imports = new Set<string>();
  const exports = new Set<string>();
  const classStack: { name: string; bodyDepth: number }[] = [];
  let braceDepth = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const masked = maskedLines[i];
    const trimmedMasked = masked.trim();
    const lineNumber = i + 1;

    // Extract imports / requires from raw line if masked line shows import/export/require statement
    if (/\b(?:import|export)\b/.test(masked) && /\bfrom\b/.test(masked)) {
      const m = /\bfrom\s+['"]([^'"]+)['"]/.exec(raw);
      if (m) imports.add(m[1]);
    }
    if (/\brequire\s*\(/.test(masked)) {
      for (const m of raw.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        imports.add(m[1]);
      }
    }
    if (/^\s*import\s+['"]([^'"]+)['"]/.test(raw) && /^\s*import\b/.test(masked)) {
      const m = /^\s*import\s+['"]([^'"]+)['"]/.exec(raw);
      if (m) imports.add(m[1]);
    }

    // Pop finished classes BEFORE checking current line declarations when leading '}' closes a class
    let leadingCloses = 0;
    for (const ch of trimmedMasked) {
      if (ch === '}') leadingCloses++;
      else break;
    }
    const effectiveDepth = Math.max(0, braceDepth - leadingCloses);
    while (classStack.length && effectiveDepth < classStack[classStack.length - 1].bodyDepth) {
      classStack.pop();
    }

    const activeClass = classStack.length && effectiveDepth === classStack[classStack.length - 1].bodyDepth
      ? classStack[classStack.length - 1]
      : undefined;

    if (trimmedMasked) {
      let matched: { name: string; kind: SymbolKind; exported: boolean; parent?: string } | null = null;

      // 1. Class declaration
      const classMatch = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmedMasked);
      if (classMatch) {
        const exported = /^export\b/.test(trimmedMasked);
        matched = { name: classMatch[1], kind: 'class', exported };
        if (exported) exports.add(classMatch[1]);
      }

      // 2. Interface / Type / Enum
      if (!matched) {
        const typeMatch = /^(?:export\s+)?(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmedMasked);
        if (typeMatch) {
          const exported = /^export\b/.test(trimmedMasked);
          matched = { name: typeMatch[2], kind: typeMatch[1] as SymbolKind, exported };
          if (exported) exports.add(typeMatch[2]);
        }
      }

      // 3. Function declaration
      if (!matched) {
        const fnMatch = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(trimmedMasked);
        if (fnMatch) {
          const exported = /^export\b/.test(trimmedMasked);
          matched = { name: fnMatch[1], kind: 'function', exported };
          if (exported) exports.add(fnMatch[1]);
        }
      }

      // 4. Top-level const/let/var arrow or function expression
      if (!matched && effectiveDepth === 0) {
        const arrowMatch = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(trimmedMasked)
          ?? /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?function\b/.exec(trimmedMasked);
        if (arrowMatch) {
          const exported = /^export\b/.test(trimmedMasked);
          matched = { name: arrowMatch[1], kind: 'function', exported };
          if (exported) exports.add(arrowMatch[1]);
        }
      }

      // 5. CommonJS exports / prototype method
      if (!matched && effectiveDepth === 0) {
        const cjsMatch = /^(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(trimmedMasked);
        if (cjsMatch) {
          matched = { name: cjsMatch[1], kind: 'export', exported: true };
          exports.add(cjsMatch[1]);
        } else {
          const protoMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\.prototype\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(trimmedMasked);
          if (protoMatch) {
            matched = { name: protoMatch[2], kind: 'method', parent: protoMatch[1], exported: false };
          }
        }
      }

      // 6. Class method / constructor / getter / setter / arrow field inside class body
      if (!matched && activeClass) {
        let methodMatch = /^(?:(?:public|private|protected|static|readonly|override|abstract|async|declare)\s+)*(?:(get|set)\s+)?(\*?\s*(?:#?[A-Za-z_$][A-Za-z0-9_$]*))\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{/.exec(trimmedMasked)
          ?? /^(?:(?:public|private|protected|static|readonly|override)\s+)*(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(trimmedMasked);
        if (!methodMatch) {
          // Support multiline class method signatures whose `)` and `{` appear on subsequent lines
          const multiHead = /^(?:(?:public|private|protected|static|readonly|override|abstract|async)\s+)*(?:(get|set)\s+)?(\*?\s*(?:#?[A-Za-z_$][A-Za-z0-9_$]*))\s*(?:<[^>]*>)?\s*\([^)]*$/.exec(trimmedMasked);
          if (multiHead) {
            const lookahead = maskedLines.slice(i, Math.min(maskedLines.length, i + 8)).join(' ');
            if (/\)\s*(?::[^{;]+)?\{/.test(lookahead)) {
              methodMatch = multiHead;
            }
          }
        }
        if (methodMatch) {
          const candidateName = (methodMatch[2] ?? methodMatch[1] ?? '').replace(/^\*\s*/, '').trim();
          if (candidateName && !JS_CONTROL_KEYWORDS.has(candidateName)) {
            matched = { name: candidateName, kind: 'method', parent: activeClass.name, exported: false };
          }
        }
      }

      // Track module.exports = { Foo, Bar } or exports.Foo = Foo
      if (effectiveDepth === 0 && /^module\.exports\s*=\s*\{/.test(trimmedMasked)) {
        const block = raw.slice(raw.indexOf('{'));
        for (const id of block.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
          if (!JS_CONTROL_KEYWORDS.has(id[1])) exports.add(id[1]);
        }
      } else if (effectiveDepth === 0 && /^export\s*\{/.test(trimmedMasked)) {
        for (const id of trimmedMasked.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
          if (id[1] !== 'export' && id[1] !== 'as' && id[1] !== 'type' && id[1] !== 'from') exports.add(id[1]);
        }
      }

      if (matched) {
        const { rawLine, completeLine } = makeRawLine(raw);
        const endLine = findBraceEndLine(maskedLines, i);
        symbols.push({
          name: matched.name,
          kind: matched.kind,
          line: lineNumber,
          endLine,
          ...(matched.parent ? { parent: matched.parent } : {}),
          exported: matched.exported,
          rawLine,
          completeLine,
        });
        if (matched.kind === 'class') {
          const { open } = countBraces(masked);
          if (open > 0) {
            classStack.push({ name: matched.name, bodyDepth: effectiveDepth + 1 });
          } else {
            // Handle class declaration whose '{' is on the next line
            const nextMasked = maskedLines[i + 1] ?? '';
            if (nextMasked.includes('{')) {
              classStack.push({ name: matched.name, bodyDepth: effectiveDepth + 1 });
            }
          }
        }
      }
    }

    const { open, close } = countBraces(masked);
    braceDepth = Math.max(0, braceDepth + open - close);
    while (classStack.length && braceDepth < classStack[classStack.length - 1].bodyDepth) {
      classStack.pop();
    }
  }

  return { symbols, imports: [...imports], exports: [...exports] };
}

function extractPython(rawLines: string[], maskedLines: string[]): { symbols: CodeSymbol[]; imports: string[]; exports: string[] } {
  const symbols: CodeSymbol[] = [];
  const imports = new Set<string>();
  const exports = new Set<string>();
  const classStack: { name: string; indent: number }[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const masked = maskedLines[i];
    if (!masked.trim()) continue;
    const indent = masked.length - masked.trimStart().length;

    const fromImp = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\b/.exec(raw);
    if (fromImp && /^\s*from\b/.test(masked)) imports.add(fromImp[1]);
    const plainImp = /^\s*import\s+([A-Za-z0-9_.]+)/.exec(raw);
    if (plainImp && /^\s*import\b/.test(masked)) imports.add(plainImp[1]);

    while (classStack.length && indent <= classStack[classStack.length - 1].indent) {
      classStack.pop();
    }

    const decl = /^\s*(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(masked);
    if (decl) {
      const kind: SymbolKind = decl[1] === 'class' ? 'class' : (classStack.length ? 'method' : 'function');
      const name = decl[2];
      const parent = classStack.length ? classStack[classStack.length - 1].name : undefined;
      let endLine = i + 1;
      for (let j = i + 1; j < maskedLines.length; j++) {
        const t = maskedLines[j].trim();
        if (!t) continue;
        const nextIndent = maskedLines[j].length - maskedLines[j].trimStart().length;
        if (nextIndent <= indent) break;
        endLine = j + 1;
      }
      const { rawLine, completeLine } = makeRawLine(raw);
      const exported = indent === 0 && !name.startsWith('_');
      if (exported) exports.add(name);
      symbols.push({
        name,
        kind,
        line: i + 1,
        endLine,
        ...(parent ? { parent } : {}),
        exported,
        rawLine,
        completeLine,
      });
      if (decl[1] === 'class') classStack.push({ name, indent });
    }
  }

  return { symbols, imports: [...imports], exports: [...exports] };
}

function extractGoOrRust(
  rawLines: string[],
  maskedLines: string[],
  language: 'go' | 'rust',
): { symbols: CodeSymbol[]; imports: string[]; exports: string[] } {
  const symbols: CodeSymbol[] = [];
  const imports = new Set<string>();
  const exports = new Set<string>();

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = maskedLines[i].trim();
    if (!trimmed) continue;

    if (language === 'go') {
      const fn = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      const tp = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(trimmed);
      if (fn) {
        const exported = /^[A-Z]/.test(fn[1]);
        if (exported) exports.add(fn[1]);
        const { rawLine, completeLine } = makeRawLine(raw);
        symbols.push({
          name: fn[1],
          kind: /^func\s*\(/.test(trimmed) ? 'method' : 'function',
          line: i + 1,
          endLine: findBraceEndLine(maskedLines, i),
          exported,
          rawLine,
          completeLine,
        });
      } else if (tp) {
        const exported = /^[A-Z]/.test(tp[1]);
        if (exported) exports.add(tp[1]);
        const { rawLine, completeLine } = makeRawLine(raw);
        symbols.push({
          name: tp[1],
          kind: tp[2] === 'interface' ? 'interface' : 'class',
          line: i + 1,
          endLine: findBraceEndLine(maskedLines, i),
          exported,
          rawLine,
          completeLine,
        });
      }
    } else {
      const fn = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      const item = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (fn) {
        const exported = /^pub\b/.test(trimmed);
        if (exported) exports.add(fn[1]);
        const { rawLine, completeLine } = makeRawLine(raw);
        symbols.push({
          name: fn[1],
          kind: 'function',
          line: i + 1,
          endLine: findBraceEndLine(maskedLines, i),
          exported,
          rawLine,
          completeLine,
        });
      } else if (item) {
        const exported = /^pub\b/.test(trimmed);
        if (exported) exports.add(item[2]);
        const { rawLine, completeLine } = makeRawLine(raw);
        const kind: SymbolKind = item[1] === 'trait' ? 'interface' : item[1] === 'enum' ? 'enum' : item[1] === 'type' ? 'type' : 'class';
        symbols.push({
          name: item[2],
          kind,
          line: i + 1,
          endLine: findBraceEndLine(maskedLines, i),
          exported,
          rawLine,
          completeLine,
        });
      }
    }
  }
  return { symbols, imports: [...imports], exports: [...exports] };
}

function extractMarkdown(rawLines: string[]): { symbols: CodeSymbol[]; imports: string[]; exports: string[] } {
  const symbols: CodeSymbol[] = [];
  let inFence = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const { rawLine, completeLine } = makeRawLine(line);
      symbols.push({
        name: heading[2].trim(),
        kind: 'heading',
        line: i + 1,
        endLine: i + 1,
        exported: true,
        rawLine,
        completeLine,
      });
    }
  }
  return { symbols, imports: [], exports: [] };
}

function extractJsonKeys(rawLines: string[]): { symbols: CodeSymbol[]; imports: string[]; exports: string[] } {
  const symbols: CodeSymbol[] = [];
  let depth = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (depth === 1) {
      const keyMatch = /^\s*"([^"\\]{1,80})"\s*:/.exec(line);
      if (keyMatch) {
        const { rawLine, completeLine } = makeRawLine(line);
        symbols.push({
          name: keyMatch[1],
          kind: 'key',
          line: i + 1,
          endLine: i + 1,
          exported: false,
          rawLine,
          completeLine,
        });
      }
    }
    for (let j = 0; j < line.length; j++) {
      if (line[j] === '{') depth++;
      else if (line[j] === '}') depth = Math.max(0, depth - 1);
    }
  }
  return { symbols, imports: [], exports: [] };
}

export function extractFileSymbols(filePath: string, text: string): FileSymbolIndex {
  const language = detectLanguage(filePath);
  const rawLines = text.split(/\r?\n/);
  const maskedText = maskCommentsAndStrings(text, language);
  const maskedLines = maskedText.split(/\r?\n/);

  let parsed: { symbols: CodeSymbol[]; imports: string[]; exports: string[] };
  if (language === 'js' || language === 'ts') {
    parsed = extractJsTs(rawLines, maskedLines);
  } else if (language === 'python') {
    parsed = extractPython(rawLines, maskedLines);
  } else if (language === 'go' || language === 'rust') {
    parsed = extractGoOrRust(rawLines, maskedLines, language);
  } else if (language === 'markdown') {
    parsed = extractMarkdown(rawLines);
  } else if (language === 'json') {
    parsed = extractJsonKeys(rawLines);
  } else {
    // Generic fallback for unknown extensions: still try JS/TS top-level patterns
    parsed = extractJsTs(rawLines, maskedLines);
  }

  const declared = new Set(parsed.symbols.map(s => s.name));
  const references = (language === 'markdown' || language === 'json')
    ? []
    : extractIdentifierReferences(maskedText, declared);

  return {
    path: filePath.replaceAll('\\', '/'),
    language,
    lineCount: rawLines.length,
    symbols: parsed.symbols.slice(0, 400),
    imports: parsed.imports.slice(0, 400),
    exports: parsed.exports.slice(0, 400),
    references,
  };
}

/**
 * Formats a concise file symbol outline preserving the exact `L<line>: <trimmedLine>`
 * convention expected by existing callers and `observeSource` provenance checks.
 */
export function formatFileOutline(filePath: string, text: string, maxItems = 200): string {
  const index = extractFileSymbols(filePath, text);
  const items = index.symbols.slice(0, maxItems).map(sym => `L${sym.line}: ${sym.rawLine}`);
  if (!items.length) {
    return `${filePath}（共 ${index.lineCount} 行）：未提取到顶层符号大纲，请使用 read_file 分页读取。`;
  }
  const suffix = index.symbols.length > maxItems ? `\n[仅展示前 ${maxItems} / ${index.symbols.length} 个符号，可用 read_file 分页查看。]` : '';
  return `${filePath}（共 ${index.lineCount} 行，提取到 ${items.length} 个符号）：\n${items.join('\n')}${suffix}`;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  index: FileSymbolIndex;
}

/**
 * In-memory symbol index cache invalidated by file mtimeMs + size.
 * Strictly honors workspace boundaries through resolveResource + readResourceText.
 */
export class WorkspaceSymbolCache {
  private readonly entries = new Map<string, CacheEntry>();

  clear(): void {
    this.entries.clear();
  }

  async indexFile(ctx: ResourceContext, relativePath: string, budget?: { remaining: number }): Promise<FileSymbolIndex | null> {
    try {
      const resource = await resolveResource(ctx, relativePath, { directory: false });
      const stat = await fs.stat(resource.absolute);
      if (stat.size > 512 * 1024 || (budget && stat.size > budget.remaining)) return null;
      if (budget) budget.remaining -= stat.size;
      const cacheKey = JSON.stringify([resource.root, resource.relative, resource.displayPath]);
      const cached = this.entries.get(cacheKey);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.index;
      }
      const text = await readResourceText(ctx, resource);
      const index = extractFileSymbols(resource.displayPath, text);
      this.entries.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, index });
      return index;
    } catch {
      return null;
    }
  }

  async indexWorkspace(
    ctx: WorkspaceContext & { attachments?: ResourceContext['attachments'] },
    options: { scopePath?: string; maxFiles?: number; signal?: AbortSignal } = {},
  ): Promise<FileSymbolIndex[]> {
    options.signal?.throwIfAborted();
    const budget = { remaining: 8 * 1024 * 1024 };
    const scopePath = options.scopePath ?? '';
    const maxFiles = options.maxFiles ?? 250;
    const root = await resolveResource(ctx, scopePath, { directory: true });
    const files = await walkWorkspaceFiles(resourceWorkspace(ctx, root.root), root.relative, maxFiles);
    const results: FileSymbolIndex[] = [];

    for (const file of files) {
      options.signal?.throwIfAborted();
      if (!budget.remaining) break;
      const target = root.attachment
        ? `attachment:${root.attachment.id}/${file}`
        : root.inWorkspace
          ? file
          : path.join(root.root, file);
      const indexed = await this.indexFile(ctx, target, budget);
      options.signal?.throwIfAborted();
      if (indexed) results.push(indexed);
    }
    return results;
  }
}
