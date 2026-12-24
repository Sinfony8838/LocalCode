import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { workspaceContext, WorkspaceAccessError } from '../src/core/workspace-context.js';
import { createWorkspaceTools, type WorkspaceToolContext } from '../src/agent/tools.js';
import { SourceEvidence } from '../src/agent/delegation.js';
import {
  compileGlobToRegExp,
  executeWorkspaceSearch,
  hasUnsafeRegexPattern,
  matchesIncludePattern,
  splitGlobPath,
} from '../src/agent/retrieval/index.js';
import { resolveResource } from '../src/core/resources.js';
import { ToolExecutionError, classifyToolOutcome } from '../src/agent/tool-recovery/index.js';

const tempRoots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createFixture(overrides: Partial<WorkspaceToolContext> = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-search-')));
  tempRoots.push(root);
  const projectPath = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  const outside = path.join(root, 'outside');
  await Promise.all([
    fs.mkdir(path.join(projectPath, 'lib'), { recursive: true }),
    fs.mkdir(path.join(projectPath, 'src', 'agent'), { recursive: true }),
    fs.mkdir(path.join(projectPath, 'tests'), { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(path.join(outside, 'sub'), { recursive: true }),
  ]);

  await fs.writeFile(
    path.join(projectPath, 'lib', 'option.js'),
    [
      'class Option {',
      '  constructor(flags) {',
      '    this.flags = flags;',
      '    this.uniqueValues = false;',
      '  }',
      '  unique(enabled = true) {',
      '    this.uniqueValues = Boolean(enabled);',
      '    return this;',
      '  }',
      '}',
      'exports.Option = Option;',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(projectPath, 'lib', 'command.js'),
    [
      'const { Option } = require("./option.js");',
      'class Command {',
      '  createOption(flags) {',
      '    return new Option(flags);',
      '  }',
      '}',
      'exports.Command = Command;',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(projectPath, 'src', 'agent', 'tools.ts'),
    'export function searchEntry() {\n  return "uniqueValues helper";\n}\n',
  );
  await fs.writeFile(
    path.join(projectPath, 'tests', 'option.test.js'),
    'test("uniqueValues behavior", () => { /* uniqueValues */ });\n',
  );
  await fs.writeFile(path.join(projectPath, 'README.md'), '# Project\nDocuments uniqueValues option.\n');
  await fs.writeFile(path.join(outside, 'ext.ts'), 'export const externalMarker = "EXT_FOUND";\n');
  await fs.writeFile(path.join(outside, 'sub', 'nested.ts'), 'export const nestedMarker = "NESTED_EXT";\n');

  const baseCtx: WorkspaceToolContext = {
    ...workspaceContext(projectPath, dataDir),
    sessionId: 'search-session',
    runId: 'search-run',
    maxResultChars: 4000,
    approvalMode: 'full',
    emit: () => {},
    requestApproval: async () => true,
    ...overrides,
  };
  return { root, projectPath, dataDir, outside, ctx: baseCtx };
}

function runSearch(ctx: WorkspaceToolContext, args: Record<string, unknown>) {
  const tool = createWorkspaceTools(ctx).find(t => t.name === 'search')!;
  return tool.execute('s-call', args, undefined, undefined, {} as never);
}

describe('P0: Glob semantics and safe glob-in-path splitting', () => {
  it('supports wildcards inside braces, character classes, leading ./, and scope-relative matching', () => {
    expect(compileGlobToRegExp('{*.ts,*.js}').test('option.js')).toBe(true);
    expect(compileGlobToRegExp('{*.ts,*.js}').test('tools.ts')).toBe(true);
    expect(compileGlobToRegExp('{*.ts,*.js}').test('README.md')).toBe(false);

    expect(matchesIncludePattern('lib/option.js', './lib/*.js')).toBe(true);
    expect(matchesIncludePattern('src/agent/tools.ts', 'agent/*.ts', 'agent/tools.ts')).toBe(true);
    expect(matchesIncludePattern('attachment:att1/sub/nested.ts', 'sub/*.ts')).toBe(true);
    expect(matchesIncludePattern('lib/option.js', '*.js, *.ts')).toBe(true);
    expect(matchesIncludePattern('lib/a1.ts', '[a-c]?.ts')).toBe(true);
    expect(matchesIncludePattern('lib/z1.ts', '[!a-c]?.ts')).toBe(true);
    expect(matchesIncludePattern('lib/a1.ts', '[!a-c]?.ts')).toBe(false);
  });

  it('safely splits glob-in-path while refusing traversal, .git, and UNC paths', () => {
    expect(splitGlobPath('lib/*.js')).toEqual({ staticPrefix: 'lib', globPattern: '*.js' });
    expect(splitGlobPath('src/**/*.ts')).toEqual({ staticPrefix: 'src', globPattern: '**/*.ts' });
    expect(splitGlobPath('*.md')).toEqual({ staticPrefix: '', globPattern: '*.md' });
    expect(splitGlobPath('attachment:dir/sub/*.ts')).toEqual({ staticPrefix: 'attachment:dir/sub', globPattern: '*.ts' });
    expect(splitGlobPath('../outside/*.js')).toBeNull();
    expect(splitGlobPath('.git/*')).toBeNull();
    expect(splitGlobPath('\\\\server\\share\\*.js')).toBeNull();
    expect(splitGlobPath('lib/option.js')).toBeNull();
  });
});

describe('P0: Unified file, directory, external, and attachment search', () => {
  it('searches a single workspace file path directly (relative, ./, and Windows backslash)', async () => {
    const { ctx } = await createFixture();
    for (const filePath of ['lib/option.js', './lib/option.js', 'lib\\option.js']) {
      const res = await runSearch(ctx, { query: 'uniqueValues', path: filePath });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain('lib/option.js:4:     this.uniqueValues = false;');
      expect(text).toContain('lib/option.js:7:     this.uniqueValues = Boolean(enabled);');
      expect(text).not.toContain('lib/command.js');
      expect(res.details).toMatchObject({
        code: 'ok',
        empty: false,
        targetKind: 'file',
        matchCount: 2,
        matchedFiles: 1,
        scannedFiles: 1,
      });
    }
  });

  it('searches directories with omitted path, ".", "lib", and "lib/"', async () => {
    const { ctx } = await createFixture();
    for (const dirPath of [undefined, '', '.', 'lib', 'lib/']) {
      const res = await runSearch(ctx, { query: 'uniqueValues', ...(dirPath !== undefined ? { path: dirPath } : {}) });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain('lib/option.js:4:');
      expect(res.details).toMatchObject({ code: 'ok', empty: false, targetKind: 'directory' });
    }
  });

  it('distinguishes one path segment from recursive glob and honors path query case', async () => {
    const { ctx,projectPath } = await createFixture();
    await fs.mkdir(path.join(projectPath,'lib','inner'),{recursive:true});
    await fs.writeFile(path.join(projectPath,'lib','inner','nested.js'),'const needle = true;');
    const absent = await runSearch(ctx,{query:'needle',path:'lib/*.js'});
    expect(JSON.stringify(absent.content)).not.toContain('nested.js');
    expect(JSON.stringify((await runSearch(ctx,{query:'needle',path:'lib/**/*.js'})).content)).toContain('nested.js');
    const exact = await runSearch(ctx,{query:'*.JS',caseSensitive:true,mode:'path'});
    expect(JSON.stringify(exact.content)).not.toContain('nested.js');
  });

  it('supports glob-in-path safely and applies scope-relative includePattern', async () => {
    const { ctx } = await createFixture();
    const globRes = await runSearch(ctx, { query: 'uniqueValues', path: 'lib/*.js' });
    const globText = (globRes.content[0] as { text: string }).text;
    expect(globText).toContain('lib/option.js:4:');
    expect(globText).not.toContain('README.md');
    expect(globText).toContain('includePattern');
    expect(globRes.details).toMatchObject({ code: 'ok', targetKind: 'glob_scoped' });

    const relInclude = await runSearch(ctx, { query: 'uniqueValues', path: 'src', includePattern: 'agent/*.ts' });
    const relText = (relInclude.content[0] as { text: string }).text;
    expect(relText).toContain('src/agent/tools.ts:2:');
    expect(relText).not.toContain('lib/option.js');

    const braceInclude = await runSearch(ctx, { query: 'uniqueValues', includePattern: '{*.ts,*.js}' });
    const braceText = (braceInclude.content[0] as { text: string }).text;
    expect(braceText).toContain('lib/option.js');
    expect(braceText).toContain('src/agent/tools.ts');
    expect(braceText).not.toContain('README.md');
  });

  it('searches approved external single files, external directories, and text/folder attachments', async () => {
    const { outside, ctx } = await createFixture();
    const extFile = path.join(outside, 'ext.ts');

    // External single file with full access
    const extFileRes = await runSearch(ctx, { query: 'EXT_FOUND', path: extFile });
    expect((extFileRes.content[0] as { text: string }).text).toContain('EXT_FOUND');
    expect(extFileRes.details).toMatchObject({ code: 'ok', targetKind: 'file' });

    // External file in ask mode requires approval and refuses if denied
    let asked = 0;
    const deniedCtx: WorkspaceToolContext = {
      ...ctx,
      approvalMode: 'ask',
      requestApproval: async () => { asked++; return false; },
    };
    await expect(runSearch(deniedCtx, { query: 'EXT_FOUND', path: extFile })).rejects.toThrow(/拒绝/);
    expect(asked).toBe(1);

    // External directory
    const extDirRes = await runSearch(ctx, { query: 'NESTED_EXT', path: outside });
    expect((extDirRes.content[0] as { text: string }).text).toContain('NESTED_EXT');
    expect(extDirRes.details).toMatchObject({ code: 'ok', targetKind: 'directory' });

    // Text attachment & folder attachment (including single file inside folder attachment)
    const attCtx: WorkspaceToolContext = {
      ...ctx,
      attachments: [
        { id: 'txt1', name: 'ext.ts', kind: 'text', size: 40, storagePath: extFile },
        { id: 'dir1', name: 'outside', kind: 'folder', size: 0, storagePath: outside },
      ],
    };
    const txtRes = await runSearch(attCtx, { query: 'EXT_FOUND', path: 'attachment:txt1' });
    expect((txtRes.content[0] as { text: string }).text).toContain('attachment:txt1:1:');
    expect(txtRes.details).toMatchObject({ code: 'ok', targetKind: 'attachment_text' });

    const dirRes = await runSearch(attCtx, { query: 'NESTED_EXT', path: 'attachment:dir1', includePattern: 'sub/*.ts' });
    expect((dirRes.content[0] as { text: string }).text).toContain('attachment:dir1/sub/nested.ts:1:');

    const singleInFolderAtt = await runSearch(attCtx, { query: 'NESTED_EXT', path: 'attachment:dir1/sub/nested.ts' });
    expect((singleInFolderAtt.content[0] as { text: string }).text).toContain('attachment:dir1/sub/nested.ts:1:');
    expect(singleInFolderAtt.details).toMatchObject({ code: 'ok', targetKind: 'file' });
  });

  it('preserves strict security isolation for protected roots, evaluation mode, and binary files', async () => {
    const { projectPath, outside, ctx } = await createFixture();
    const privateData = path.join(projectPath, 'app-home', 'data');
    await fs.mkdir(privateData, { recursive: true });
    await fs.writeFile(path.join(privateData, 'secret.txt'), 'TOP_SECRET');
    await fs.writeFile(path.join(projectPath, 'lib', 'blob.bin'), Buffer.from([0x01, 0x00, 0x02]));

    const isolatedCtx: WorkspaceToolContext = {
      ...ctx,
      ...workspaceContext(projectPath, privateData),
    };
    const readSpy = vi.spyOn(fs, 'readFile');
    await expect(runSearch(isolatedCtx, { query: 'TOP_SECRET', path: 'app-home/data/secret.txt' })).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(runSearch(isolatedCtx, { query: 'TOP_SECRET', path: 'app-home/data/*.txt' })).rejects.toBeInstanceOf(WorkspaceAccessError);
    expect(readSpy).not.toHaveBeenCalled();

    // Evaluation mode blocks absolute paths, globbed external paths, traversal, and attachments
    const evalCtx: WorkspaceToolContext = { ...ctx, evaluation: true };
    for (const bad of [outside, path.join(outside, '*.ts'), '../outside/*.ts', 'attachment:dir1']) {
      await expect(runSearch(evalCtx, { query: 'EXT', path: bad })).rejects.toThrow();
    }

    // Explicit binary single-file search surfaces error; directory search skips binary safely
    await expect(runSearch(ctx, { query: 'abc', path: 'lib/blob.bin' })).rejects.toThrow(/二进制/);
    const dirRes = await runSearch(ctx, { query: 'uniqueValues', path: 'lib' });
    expect(dirRes.details).toMatchObject({ code: 'ok', skippedFiles: 1 });
  });
});

describe('P0: Regex safety, path mode, ranking, context merging, and error distinction', () => {
  it('handles regex, rejects invalid regex and ReDoS patterns with invalid_regex code', async () => {
    const { ctx } = await createFixture();
    const ok = await runSearch(ctx, { query: 'unique\\w+\\s*=', isRegex: true, path: 'lib/option.js' });
    expect((ok.content[0] as { text: string }).text).toContain('this.uniqueValues = false;');

    await expect(runSearch(ctx, { query: '[unclosed', isRegex: true })).rejects.toMatchObject({
      name: 'ToolExecutionError',
      errorCode: 'invalid_regex',
    });
    expect(hasUnsafeRegexPattern('(a+)+$')).toBe(true);
    await expect(runSearch(ctx, { query: '(a+)+$', isRegex: true })).rejects.toMatchObject({
      name: 'ToolExecutionError',
      errorCode: 'invalid_regex',
    });
  });

  it('supports literal and glob queries in mode="path" with basename-first ranking', async () => {
    const { ctx } = await createFixture();
    const globMode = await runSearch(ctx, { query: '*.js', mode: 'path' });
    const globText = (globMode.content[0] as { text: string }).text;
    expect(globText).toContain('lib/option.js');
    expect(globText).toContain('lib/command.js');
    expect(globText).not.toContain('README.md');

    const literalMode = await runSearch(ctx, { query: 'option.js', mode: 'path' });
    const lines = (literalMode.content[0] as { text: string }).text.split('\n');
    expect(lines[0]).toBe('lib/option.js');
  });

  it('merges overlapping context lines without duplication and enforces multi-file diversity cap', async () => {
    const { projectPath, ctx } = await createFixture();
    await fs.writeFile(
      path.join(projectPath, 'lib', 'adjacent.js'),
      ['line1', 'matchA target', 'matchB target', 'line4', 'line5', 'line6', 'line7', 'matchC target', 'line9'].join('\n'),
    );
    const ctxRes = await runSearch(ctx, { query: 'target', path: 'lib/adjacent.js', contextLines: 1 });
    const text = (ctxRes.content[0] as { text: string }).text;
    // Lines 2 and 3 overlap context: line 2 and line 3 must appear ONCE each, separated by '--' before line 7..9
    expect(text.match(/lib\/adjacent\.js:2:/g)).toHaveLength(1);
    expect(text.match(/lib\/adjacent\.js:3:/g)).toHaveLength(1);
    expect(text).toContain('\n--\n');

    // Noisy file with 30 matches must not starve another matching source file in directory search
    const noisy = Array.from({ length: 30 }, (_, i) => `const hit_${i} = "DIVERSITY_TOKEN";`).join('\n');
    await fs.writeFile(path.join(projectPath, 'lib', 'a-noisy.js'), noisy);
    await fs.writeFile(path.join(projectPath, 'lib', 'z-core.js'), 'export function DIVERSITY_TOKEN() { return 1; }\n');

    const dirRes = await runSearch(ctx, { query: 'DIVERSITY_TOKEN', path: 'lib', maxResults: 10 });
    const dirText = (dirRes.content[0] as { text: string }).text;
    expect(dirText).toContain('lib/z-core.js:1:');
    expect(dirText).toContain('lib/a-noisy.js:');
    expect(dirText).toContain('另有');
    expect(dirRes.details).toMatchObject({ code: 'ok', truncated: true, matchedFiles: 2 });

    // Searching the single noisy file directly returns all 10 without per-file cap
    const singleRes = await runSearch(ctx, { query: 'DIVERSITY_TOKEN', path: 'lib/a-noisy.js', maxResults: 10 });
    expect(singleRes.details).toMatchObject({ code: 'ok', matchCount: 10, matchedFiles: 1 });
  });

  it('clearly distinguishes no_results from not_found without leaking host paths or widening scope', async () => {
    const { root, ctx } = await createFixture();

    const emptyRes = await runSearch(ctx, { query: 'DOES_NOT_EXIST_TOKEN', path: 'lib', includePattern: '*.py' });
    const emptyText = (emptyRes.content[0] as { text: string }).text;
    expect(emptyText.startsWith('未找到匹配项。')).toBe(true);
    expect(emptyText).toContain('includePattern "*.py"');
    expect(emptyRes.details).toMatchObject({ code: 'no_results', empty: true, matchCount: 0 });
    expect(classifyToolOutcome('search', false, emptyRes, emptyText)).toEqual({ code: 'no_results', empty: true });

    // Missing path must fail with not_found (never broaden to project root!) and never leak temp root
    let caught: unknown;
    try {
      await runSearch(ctx, { query: 'uniqueValues', path: 'lib/missing-file.js' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ToolExecutionError);
    expect((caught as ToolExecutionError).errorCode).toBe('not_found');
    expect((caught as Error).message).not.toContain(root);
    expect(classifyToolOutcome('search', true, { details: {} }, (caught as Error).message).code).toBe('not_found');
  });

  it('observes only complete untruncated visible lines for delegation provenance', async () => {
    const { projectPath, ctx } = await createFixture();
    const longLine = `const LONG_MARKER = "${'x'.repeat(420)}";`;
    const shortLine = 'const SHORT_MARKER = 1;';
    await fs.writeFile(path.join(projectPath, 'lib', 'lines.js'), `${shortLine}\n${longLine}\nconst TAIL_MARKER = 2;\n`);

    const evidence = new SourceEvidence();
    const signal = new AbortController().signal;
    await runSearch({ ...ctx, observeSource: evidence.observe }, { query: 'MARKER', path: 'lib/lines.js' });

    // Short visible lines are observed; 420-char line truncated at 300 chars MUST NOT be observed
    expect(await evidence.check('lib/lines.js:1 lib/lines.js:2 lib/lines.js:3', 'lib', ctx, signal)).toEqual({
      citationCount: 3,
      verifiedCount: 2,
    });

    // When output is cut off by maxResultChars, lines after the cutoff MUST NOT be observed
    const smallEvidence = new SourceEvidence();
    await runSearch(
      { ...ctx, observeSource: smallEvidence.observe, maxResultChars: 140 },
      { query: 'MARKER', path: 'lib/lines.js' },
    );
    expect(await smallEvidence.check('lib/lines.js:1 lib/lines.js:3', 'lib', ctx, signal)).toEqual({
      citationCount: 2,
      verifiedCount: 1,
    });
  });

  it('enforces cumulative read-byte cap, candidate-based timeout, and never trims leading/trailing whitespace in path', async () => {
    const { projectPath, ctx } = await createFixture();
    // Leading/trailing spaces must NOT be silently trimmed to change permission/scope
    expect(splitGlobPath(' lib/*.js')).toBeNull();
    expect(splitGlobPath('lib/*.js ')).toBeNull();
    await expect(runSearch(ctx, { query: 'uniqueValues', path: 'lib ' })).rejects.toThrow(/保留名称|不存在|路径/);
    await expect(runSearch(ctx, { query: 'uniqueValues', path: ' lib' })).rejects.toThrow(/不存在|路径/);
    await expect(runSearch(ctx, { query: 'uniqueValues', path: '   ' })).rejects.toThrow(/保留名称|路径/);

    // Create multiple sizable files to trigger cumulative read-byte budget cleanly
    const bigDir = path.join(projectPath, 'bulk');
    await fs.mkdir(bigDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(
        path.join(bigDir, `f${i}.txt`),
        `HEADER_${i} CAP_NEEDLE\n${'a'.repeat(4000)}\n`,
      );
    }
    const capped = await executeWorkspaceSearch(
      ctx,
      { query: 'CAP_NEEDLE', path: 'bulk' },
      {
        toolCallId: 'cap-1',
        ensureActive: () => {},
        resolve: (input, opts) => resolveResource(ctx, input, opts),
        maxTotalReadBytes: 9000,
      },
    );
    expect(capped.details.truncated).toBe(true);
    expect(capped.details.scannedFiles).toBeLessThan(6);
    expect(capped.text).toContain('达到累计读取上限');

    // Candidate-based timeout triggers even when candidates are all binary/skipped
    const binDir = path.join(projectPath, 'bins');
    await fs.mkdir(binDir, { recursive: true });
    for (let i = 0; i < 30; i++) {
      await fs.writeFile(path.join(binDir, `b${i}.bin`), Buffer.from([0x00, 0x01, i]));
    }
    let tick = 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      tick += 500;
      return tick;
    });
    try {
      const timed = await executeWorkspaceSearch(
        ctx,
        { query: 'ANY', path: 'bins' },
        {
          toolCallId: 'time-1',
          ensureActive: () => {},
          resolve: (input, opts) => resolveResource(ctx, input, opts),
          timeBudgetMs: 100,
        },
      );
      expect(timed.details.code).toBe('no_results');
      expect(timed.details.truncated).toBe(true);
      expect(timed.text).toContain('时间预算');
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('P1: Independently toggleable optimizations, exact parity, and bounded retention', () => {
  it('produces identical text, details, and observedLines across all optimization flag combinations', async () => {
    const { projectPath, ctx } = await createFixture();
    await fs.writeFile(
      path.join(projectPath, 'lib', 'crlf.js'),
      [
        'const before = 1;',
        'export function targetToken() {',
        '  return "TARGETTOKEN";',
        '}',
        `const overLong = "${'y'.repeat(350)} targetToken";`,
        'const tail = 2;',
      ].join('\r\n'),
    );
    // Line where token starts at 9998 and ends at 10009 (must NOT match 10,000-char scan window)
    const boundaryLine = `${'a'.repeat(9998)}targetToken`;
    await fs.writeFile(path.join(projectPath, 'lib', 'boundary.js'), `${boundaryLine}\nconst afterBoundary = "ok";\n`);

    const queries = [
      { query: 'targetToken', path: 'lib', contextLines: 1, maxResults: 20 },
      { query: 'TARGETTOKEN', path: 'lib', caseSensitive: true, contextLines: 0, maxResults: 20 },
      { query: 'target\\w+', path: 'lib', isRegex: true, contextLines: 1, maxResults: 20 },
    ];
    const flagSets = [
      { fastBoundaryRead: false, fastLineScan: false, boundedRetention: false },
      { fastBoundaryRead: true, fastLineScan: false, boundedRetention: false },
      { fastBoundaryRead: false, fastLineScan: true, boundedRetention: false },
      { fastBoundaryRead: false, fastLineScan: false, boundedRetention: true },
      { fastBoundaryRead: true, fastLineScan: true, boundedRetention: true },
    ];

    for (const q of queries) {
      const results = [];
      for (const optimizations of flagSets) {
        results.push(await executeWorkspaceSearch(ctx, q, {
          toolCallId: 'opt-parity',
          ensureActive: () => {},
          resolve: (input, opts) => resolveResource(ctx, input, opts),
          optimizations,
        }));
      }
      const baseline = results[0];
      for (let i = 1; i < results.length; i++) {
        expect(results[i].text).toBe(baseline.text);
        expect(results[i].details).toEqual(baseline.details);
        expect(results[i].observedLines.map(o => ({
          file: o.file,
          number: o.number,
          complete: o.complete,
          rendered: o.rendered,
          offset: o.offset,
        }))).toEqual(baseline.observedLines.map(o => ({
          file: o.file,
          number: o.number,
          complete: o.complete,
          rendered: o.rendered,
          offset: o.offset,
        })));
      }
      expect(baseline.text).not.toContain('boundary.js');
    }

    // Verify complete-line observeSource invariant still excludes >300-char lines in fast mode
    const evidence = new SourceEvidence();
    await runSearch({ ...ctx, observeSource: evidence.observe }, { query: 'targetToken', path: 'lib/crlf.js' });
    const checked = await evidence.check('lib/crlf.js:2 lib/crlf.js:3 lib/crlf.js:5', 'lib', ctx, new AbortController().signal);
    expect(checked).toEqual({ citationCount: 3, verifiedCount: 2 });
  });

  it.each([true, false])('charges binary reads and stops before exceeding the remaining bytes (cache %s)', async fastBoundaryRead => {
    const { projectPath, ctx } = await createFixture();
    const dir = path.join(projectPath, 'raw');
    await fs.mkdir(dir);
    for (const name of ['a', 'b', 'c']) await fs.writeFile(path.join(dir, name + '.txt'), Buffer.alloc(900));
    const result = await executeWorkspaceSearch(ctx, { path: 'raw', query: 'target' }, {
      toolCallId: 'binary-limit', ensureActive: () => {}, maxTotalReadBytes: 1000,
      optimizations: { fastBoundaryRead }, resolve: (input, opts) => resolveResource(ctx, input, opts),
    });
    expect(result.details).toMatchObject({ scannedFiles: 0, skippedFiles: 1, truncated: true });
  });

  it('preserves literal Unicode matching and reports clipped lines without citing them', async () => {
    const { projectPath, ctx } = await createFixture();
    await fs.writeFile(path.join(projectPath, 'src', 'unicode.txt'), 'Kelvin\nİstanbul\nς\n' + 'x'.repeat(350) + 'tail_match\r');
    const probe = (query: string) => executeWorkspaceSearch(ctx, { path: 'src', query }, {
      toolCallId: 'unicode', ensureActive: () => {}, resolve: (input, opts) => resolveResource(ctx, input, opts),
    });
    expect((await probe('kelvin')).text).toContain('Kelvin');
    expect((await probe('i')).text).toContain('İstanbul');
    expect((await probe('σ')).details.empty).toBe(true);
    const clipped = await probe('tail_match');
    expect(clipped.details.truncated).toBe(true);
    expect(clipped.observedLines).toEqual([]);
  });

  it('skips hardlinks and protected directories identically under fastBoundaryRead', async () => {
    const { projectPath, ctx } = await createFixture();
    const hardSrc = path.join(projectPath, 'lib', 'hard-src.js');
    const hardLink = path.join(projectPath, 'lib', 'hard-link.js');
    await fs.writeFile(hardSrc, 'export const HARDLINK_TOKEN = 1;\n');
    let linked = false;
    try {
      await fs.link(hardSrc, hardLink);
      linked = true;
    } catch {
      linked = false;
    }

    const privateData = path.join(projectPath, 'app-home', 'data');
    await fs.mkdir(privateData, { recursive: true });
    await fs.writeFile(path.join(privateData, 'secret.js'), 'export const HARDLINK_TOKEN = "SECRET";\n');
    const isolatedCtx: WorkspaceToolContext = {
      ...ctx,
      ...workspaceContext(projectPath, privateData),
    };

    const fastRes = await executeWorkspaceSearch(isolatedCtx, { query: 'HARDLINK_TOKEN' }, {
      toolCallId: 'fast-sec',
      ensureActive: () => {},
      resolve: (input, opts) => resolveResource(isolatedCtx, input, opts),
      optimizations: { fastBoundaryRead: true, fastLineScan: true, boundedRetention: true },
    });
    const slowRes = await executeWorkspaceSearch(isolatedCtx, { query: 'HARDLINK_TOKEN' }, {
      toolCallId: 'slow-sec',
      ensureActive: () => {},
      resolve: (input, opts) => resolveResource(isolatedCtx, input, opts),
      optimizations: { fastBoundaryRead: false, fastLineScan: false, boundedRetention: false },
    });
    expect(fastRes.text).toBe(slowRes.text);
    expect(fastRes.text).not.toContain('SECRET');
    if (linked) {
      expect(fastRes.text).not.toContain('hard-link.js');
      expect(fastRes.text).not.toContain('hard-src.js');
    }
  });
});
