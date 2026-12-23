/**
 * Cross-platform glob matching and safe glob-in-path splitting for workspace search.
 * Supports `*`, recursive double-star segments, `?`, `{a,b}` (including wildcards inside braces), and `[a-z]` / `[!a]`.
 */

export function normalizeGlobPath(value: string): string {
  let out = value.trim().replaceAll('\\', '/');
  out = out.replace(/\/{2,}/g, '/');
  while (out.startsWith('./')) {
    out = out.slice(2);
  }
  return out;
}

export function hasGlobMagic(value: string): boolean {
  return /[*?]/.test(value) || /\{[^}]*,[^}]*\}/.test(value) || /\[[^\]]+\]/.test(value);
}

function escapeRegexChar(ch: string): string {
  return /[.+^$()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function splitTopLevelAlternatives(content: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === '[' && !inClass) inClass = true;
    else if (c === ']' && inClass) inClass = false;
    else if (!inClass) {
      if (c === '{') depth++;
      else if (c === '}') depth = Math.max(0, depth - 1);
      else if (c === ',' && depth === 0) {
        parts.push(content.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(content.slice(start));
  return parts;
}

function findMatchingBrace(pattern: string, openIndex: number): number {
  let depth = 0;
  let inClass = false;
  for (let i = openIndex; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '[' && !inClass) inClass = true;
    else if (c === ']' && inClass) inClass = false;
    else if (!inClass) {
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function globSegmentToRegexSource(pattern: string, depth: number): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // Collapse consecutive stars (*** -> **)
        while (pattern[i + 1] === '*') i++;
        if (pattern[i + 1] === '/') {
          out += '(?:.*/)?';
          i++;
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = pattern.slice(i + 1, close);
        let negated = false;
        if (body.startsWith('!') || body.startsWith('^')) {
          negated = true;
          body = body.slice(1);
        }
        // Escape backslashes and unescaped brackets/slashes safely inside [...]
        const safeBody = body.replace(/\\/g, '\\\\').replace(/\[/g, '\\[');
        out += `[${negated ? '^' : ''}${safeBody}]`;
        i = close;
      } else {
        out += '\\[';
      }
    } else if (c === '{' && depth < 4) {
      const close = findMatchingBrace(pattern, i);
      if (close > i) {
        const inner = pattern.slice(i + 1, close);
        const branches = splitTopLevelAlternatives(inner);
        if (branches.length > 1) {
          out += `(?:${branches.map(branch => globSegmentToRegexSource(branch, depth + 1)).join('|')})`;
        } else {
          out += `\\{${globSegmentToRegexSource(inner, depth + 1)}\\}`;
        }
        i = close;
      } else {
        out += '\\{';
      }
    } else {
      out += escapeRegexChar(c);
    }
  }
  return out;
}

export function compileGlobToRegExp(pattern: string, caseSensitive = false): RegExp {
  const clean = normalizeGlobPath(pattern);
  const source = globSegmentToRegexSource(clean, 0);
  return new RegExp(`^${source}$`, caseSensitive ? '' : 'i');
}

function stripAttachmentPrefix(displayPath: string): string {
  const match = /^attachment:[^/\\]+(?:[/\\](.*))?$/.exec(displayPath);
  return match ? (match[1] ?? '') : displayPath;
}

function splitPatterns(rawPattern: string): string[] {
  const trimmed = rawPattern.trim();
  if (!trimmed) return [];
  // Allow comma-separated patterns like "*.ts, *.tsx" while preserving "{a,b}".
  const parts = splitTopLevelAlternatives(trimmed).map(p => normalizeGlobPath(p)).filter(Boolean);
  return parts.length ? parts : [normalizeGlobPath(trimmed)];
}

/**
 * Matches a file path against an includePattern glob.
 * Supports both project-relative paths (`displayPath`) and search-scope-relative
 * paths (`relativeToScope`), as well as attachment paths (`attachment:<id>/...`).
 */
export function matchesIncludePattern(displayPath: string, pattern?: string, relativeToScope?: string, caseSensitive = false): boolean {
  if (!pattern || !pattern.trim()) return true;
  const patterns = splitPatterns(pattern);
  if (!patterns.length) return true;

  const candidates = new Set<string>();
  const normDisplay = normalizeGlobPath(displayPath);
  if (normDisplay) candidates.add(normDisplay);
  const withoutAttachment = normalizeGlobPath(stripAttachmentPrefix(displayPath));
  if (withoutAttachment) candidates.add(withoutAttachment);
  if (relativeToScope !== undefined) {
    const normScope = normalizeGlobPath(relativeToScope);
    if (normScope) candidates.add(normScope);
  }
  const baseName = normDisplay.split('/').pop() ?? normDisplay;

  return patterns.some(cleanPattern => {
    let regex: RegExp;
    try {
      regex = compileGlobToRegExp(cleanPattern, caseSensitive);
    } catch {
      return false;
    }
    if (!cleanPattern.includes('/')) {
      if (regex.test(baseName)) return true;
      for (const candidate of candidates) {
        if (regex.test(candidate)) return true;
      }
      return false;
    }
    for (const candidate of candidates) {
      if (regex.test(candidate)) return true;
    }
    return false;
  });
}

export interface SplitGlobPathResult {
  staticPrefix: string;
  globPattern: string;
}

const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * If `input` contains `*` or `?` glob wildcards (e.g. `lib/*.js` or `src/**\/*.ts`),
 * safely splits it into a static directory prefix + scope-relative glob pattern.
 * Returns null if there are no wildcards OR if the path contains traversal / unsafe
 * segments (so the caller passes the original input to normal security rejection).
 */
export function splitGlobPath(input: string): SplitGlobPathResult | null {
  // Never trim leading/trailing whitespace: path validation & permission checks
  // must inspect the exact raw string passed to beforeTool/resolve.
  if (!input || input !== input.trim() || !/[*?]/.test(input)) return null;
  if (input.includes('\0') || input.startsWith('\\') || input.startsWith('//')) return null;

  // Handle read-only folder attachment prefix: attachment:<id>/<subpath>
  const attachmentMatch = /^(attachment:[^/\\]+)[/\\](.*)$/.exec(input);
  if (attachmentMatch) {
    const prefixId = attachmentMatch[1];
    const rest = attachmentMatch[2];
    if (/[*?]/.test(prefixId)) return null;
    const sub = splitRelativeGlobSegments(rest);
    if (!sub) return null;
    return {
      staticPrefix: sub.staticPrefix ? `${prefixId}/${sub.staticPrefix}` : prefixId,
      globPattern: sub.globPattern,
    };
  }

  // Handle Windows absolute path (e.g. C:\foo\bar\*.ts) or POSIX absolute path (/foo/*.ts)
  const driveMatch = /^([A-Za-z]:[/\\])(.*)$/.exec(input);
  if (driveMatch) {
    const driveRoot = driveMatch[1];
    const rest = driveMatch[2];
    const sub = splitRelativeGlobSegments(rest);
    if (!sub) return null;
    return {
      staticPrefix: sub.staticPrefix ? `${driveRoot}${sub.staticPrefix}` : driveRoot,
      globPattern: sub.globPattern,
    };
  }

  if (input.startsWith('/')) {
    const sub = splitRelativeGlobSegments(input.slice(1));
    if (!sub) return null;
    return {
      staticPrefix: sub.staticPrefix ? `/${sub.staticPrefix}` : '/',
      globPattern: sub.globPattern,
    };
  }

  // Reject colon outside drive/attachment (ADS / invalid syntax)
  if (input.includes(':')) return null;

  return splitRelativeGlobSegments(input);
}

function splitRelativeGlobSegments(raw: string): SplitGlobPathResult | null {
  const normalized = raw.replaceAll('\\', '/');
  const pieces = normalized.split('/').filter(p => p !== '' && p !== '.');
  if (!pieces.length) return null;

  // Reject traversal, .git, or Windows reserved names anywhere in the path
  for (const part of pieces) {
    if (part === '..' || part.toLowerCase() === '.git' || /[. ]$/.test(part) || RESERVED_WIN_NAME.test(part)) {
      return null;
    }
  }

  const firstMagicIdx = pieces.findIndex(part => /[*?]/.test(part));
  if (firstMagicIdx < 0) return null;

  const staticPrefix = pieces.slice(0, firstMagicIdx).join('/');
  const globPattern = pieces.slice(firstMagicIdx).join('/');
  if (!globPattern) return null;

  return { staticPrefix, globPattern };
}
