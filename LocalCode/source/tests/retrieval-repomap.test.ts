import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { workspaceContext } from '../src/core/workspace-context.js';
import { createWorkspaceTools, extractFileOutline, type WorkspaceToolContext } from '../src/agent/tools.js';
import { SourceEvidence } from '../src/agent/delegation.js';
import {
  WorkspaceSymbolCache,
  buildDependencyGraph,
  buildRankedRepoMap,
  compressCodeSpan,
  extractFileSymbols,
  rankFilesWithPageRank,
  retrieveCodeContext,
} from '../src/agent/retrieval/index.js';

const tempRoots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createMultiModuleFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-retrieval-')));
  tempRoots.push(root);
  const projectPath = path.join(root, 'project');
  const dataDir = path.join(projectPath, 'app-home', 'data');
  await Promise.all([
    fs.mkdir(path.join(projectPath, 'lib'), { recursive: true }),
    fs.mkdir(path.join(projectPath, 'tests'), { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
  ]);

  await fs.writeFile(path.join(dataDir, 'private.js'), 'export function SECRET_PRIVATE_FN() {}\n');

  await fs.writeFile(
    path.join(projectPath, 'lib', 'option.js'),
    [
      '// class CommentedOutClass {}',
      '/* function fakeInsideComment() {} */',
      'class Option {',
      '  constructor(flags, description) {',
      '    this.flags = flags;',
      '    this.description = description;',
      '    this.defaultValue = undefined;',
      '    this.presetArg = undefined;',
      '  }',
      '  default(value, description) {',
      '    this.defaultValue = value;',
      '    return this;',
      '  }',
      '  preset(arg) {',
      '    this.presetArg = arg;',
      '    return this;',
      '  }',
      '  get isRequired() {',
      '    return Boolean(this.flags.includes("<"));',
      '  }',
      '}',
      'Option.prototype.formatHint = function() { return this.flags; };',
      'exports.Option = Option;',
    ].join('\n'),
  );

  await fs.writeFile(
    path.join(projectPath, 'lib', 'help.js'),
    [
      'const { Option } = require("./option.js");',
      'class Help {',
      '  optionDescription(option) {',
      '    if (option instanceof Option && option.presetArg) {',
      '      return `${option.description} (preset: ${option.presetArg})`;',
      '    }',
      '    return option.description;',
      '  }',
      '}',
      'exports.Help = Help;',
    ].join('\n'),
  );

  await fs.writeFile(
    path.join(projectPath, 'lib', 'command.js'),
    [
      'const { Option } = require("./option.js");',
      'const { Help } = require("./help.js");',
      'class Command {',
      '  constructor(name) {',
      '    this.name = name;',
      '    this.options = [];',
      '  }',
      '  addOption(option) {',
      '    this.options.push(option);',
      '    return this;',
      '  }',
      '  createOption(flags, desc) {',
      '    return new Option(flags, desc);',
      '  }',
      '  helpText() {',
      '    const helper = new Help();',
      '    return this.options.map(o => helper.optionDescription(o)).join("\\n");',
      '  }',
      '}',
      'exports.Command = Command;',
    ].join('\n'),
  );

  await fs.writeFile(
    path.join(projectPath, 'lib', 'standalone.js'),
    'export function unrelatedUtility() { return 1; }\n',
  );

  await fs.writeFile(
    path.join(projectPath, 'tests', 'option.test.js'),
    'const { Option } = require("../lib/option.js");\nfunction runTest() { return new Option("-a"); }\n',
  );

  const ctx: WorkspaceToolContext = {
    ...workspaceContext(projectPath, dataDir),
    sessionId: 'ret-session',
    runId: 'ret-run',
    maxResultChars: 4000,
    approvalMode: 'full',
    emit: () => {},
    requestApproval: async () => true,
  };
  return { root, projectPath, dataDir, ctx };
}

describe('P2: Lexical-aware multi-language symbol extraction and outline provenance', () => {
  it('extracts JS class methods (including default/getter/prototype), CJS exports, and ignores comments/strings', async () => {
    const { projectPath } = await createMultiModuleFixture();
    const content = await fs.readFile(path.join(projectPath, 'lib', 'option.js'), 'utf8');
    const idx = extractFileSymbols('lib/option.js', content);

    const names = idx.symbols.map(s => (s.parent ? `${s.parent}.${s.name}` : s.name));
    expect(names).toContain('Option');
    expect(names).toContain('Option.constructor');
    expect(names).toContain('Option.default');
    expect(names).toContain('Option.preset');
    expect(names).toContain('Option.isRequired');
    expect(names).toContain('Option.formatHint');
    expect(idx.exports).toContain('Option');
    expect(names).not.toContain('CommentedOutClass');
    expect(names).not.toContain('fakeInsideComment');

    const outline = extractFileOutline('lib/option.js', content);
    expect(outline).toContain('L3: class Option {');
    expect(outline).toContain('L10: default(value, description) {');
    expect(outline).toContain('L14: preset(arg) {');
  });

  it('extracts TypeScript multiline methods, Python, Go, Rust, Markdown (ignoring code fences), and JSON keys', () => {
    const ts = [
      'export class Service {',
      '  async execute(',
      '    input: string,',
      '  ): Promise<string> {',
      '    const fake = "class InsideString {}";',
      '    return input + fake;',
      '  }',
      '}',
    ].join('\n');
    const tsIdx = extractFileSymbols('service.ts', ts);
    expect(tsIdx.symbols.map(s => s.name)).toEqual(['Service', 'execute']);

    const pyIdx = extractFileSymbols('worker.py', 'from .utils import helper\nclass Runner:\n  async def start(self):\n    pass\n');
    expect(pyIdx.imports).toContain('.utils');
    expect(pyIdx.symbols.map(s => (s.parent ? `${s.parent}.${s.name}` : s.name))).toEqual(['Runner', 'Runner.start']);

    const goIdx = extractFileSymbols('server.go', 'type Server struct {}\nfunc (s *Server) Handle() {}\n');
    expect(goIdx.symbols.map(s => s.name)).toEqual(['Server', 'Handle']);

    const rsIdx = extractFileSymbols('lib.rs', 'pub struct Engine {}\npub fn run_engine() {}\n');
    expect(rsIdx.symbols.map(s => s.name)).toEqual(['Engine', 'run_engine']);

    const mdIdx = extractFileSymbols('README.md', '# Heading\n```py\n# Not a heading\n```\n## Real Section\n');
    expect(mdIdx.symbols.map(s => s.name)).toEqual(['Heading', 'Real Section']);

    const jsonIdx = extractFileSymbols('package.json', '{\n  "name": "demo",\n  "scripts": {\n    "test": "vitest"\n  }\n}\n');
    expect(jsonIdx.symbols.map(s => s.name)).toEqual(['name', 'scripts']);
  });

  it('does not record truncated long lines in read_outline observeSource', async () => {
    const { projectPath, ctx } = await createMultiModuleFixture();
    const longSig = `export function veryLongSignature(${'param: string, '.repeat(14)}last: number) { return last; }`;
    await fs.writeFile(path.join(projectPath, 'lib', 'long-outline.ts'), `export function shortFn() {}\n${longSig}\n`);

    const evidence = new SourceEvidence();
    const outlineTool = createWorkspaceTools({ ...ctx, observeSource: evidence.observe }).find(t => t.name === 'read_outline')!;
    await outlineTool.execute('o-long', { path: 'lib/long-outline.ts' }, undefined, undefined, {} as never);

    const check = await evidence.check('lib/long-outline.ts:1 lib/long-outline.ts:2', 'lib', ctx, new AbortController().signal);
    expect(check).toEqual({ citationCount: 2, verifiedCount: 1 });
  });
});

describe('P2: Dependency graph, Personalized PageRank Repo Map, and cache invalidation', () => {
  it('builds cross-file import/symbol graph and ranks core hub files higher via Personalized PageRank', async () => {
    const { ctx } = await createMultiModuleFixture();
    const cache = new WorkspaceSymbolCache();
    const indexed = await cache.indexWorkspace(ctx);

    const graph = buildDependencyGraph(indexed);
    expect([...(graph.outgoing.get('lib/command.js')?.keys() ?? [])]).toEqual(expect.arrayContaining(['lib/option.js', 'lib/help.js']));
    expect([...(graph.incoming.get('lib/option.js')?.keys() ?? [])]).toEqual(expect.arrayContaining(['lib/command.js', 'lib/help.js']));

    const ranked = rankFilesWithPageRank(graph);
    const optionRank = ranked.findIndex(r => r.path === 'lib/option.js');
    const standaloneRank = ranked.findIndex(r => r.path === 'lib/standalone.js');
    expect(optionRank).toBeGreaterThanOrEqual(0);
    expect(optionRank).toBeLessThan(standaloneRank);

    // Personalizing on queryTerms elevates matching files
    const helpFocused = rankFilesWithPageRank(graph, { queryTerms: ['optionDescription', 'help'] });
    expect(helpFocused[0].path === 'lib/help.js' || helpFocused[1].path === 'lib/help.js').toBe(true);
  });

  it('respects small budgets, handles attachment alias changes and propagates aborts', async () => {
    const {ctx,root} = await createMultiModuleFixture();
    const storagePath = path.join(root,'shared');
    await fs.mkdir(storagePath);
    await fs.writeFile(path.join(storagePath,'sum.ts'),'export const sum = 1;');
    const cache = new WorkspaceSymbolCache();
    for (const id of ['first','second']) {
      const alias = 'attachment:'+id;
      const scoped = {...ctx, attachments:[{id,kind:'folder' as const,storagePath,name:'shared'}]} as WorkspaceToolContext;
      expect((await cache.indexFile(scoped,alias+'/sum.ts'))?.path).toBe(alias+'/sum.ts');
    }
    expect((await buildRankedRepoMap(ctx,{budgetChars:20})).length).toBeLessThanOrEqual(20);
    expect((await retrieveCodeContext(ctx,'sum',{budgetChars:20})).formatted.length).toBeLessThanOrEqual(20);
    await expect(buildRankedRepoMap(ctx,{signal:AbortSignal.abort()})).rejects.toThrow();
  });

  it('generates budgeted repo map while excluding protected directories and invalidating cache on edit', async () => {
    const { projectPath, ctx } = await createMultiModuleFixture();
    const cache = new WorkspaceSymbolCache();

    const map = await buildRankedRepoMap(ctx, { budgetChars: 900, cache });
    expect(map).toContain('<project-map');
    expect(map).toContain('lib/option.js');
    expect(map).toContain('Option');
    expect(map).not.toContain('SECRET_PRIVATE_FN');
    expect(map.length).toBeLessThanOrEqual(900);

    // Cache hit avoids re-reading unchanged file; modifying file invalidates cache
    const readSpy = vi.spyOn(fs, 'readFile');
    await cache.indexFile(ctx, 'lib/option.js');
    expect(readSpy).not.toHaveBeenCalled();

    await fs.appendFile(path.join(projectPath, 'lib', 'option.js'), '\nfunction newlyAddedFn() {}\n');
    const refreshed = await cache.indexFile(ctx, 'lib/option.js');
    expect(refreshed?.symbols.some(s => s.name === 'newlyAddedFn')).toBe(true);
  });
});

describe('P2: Hierarchical code retrieval, snippet compression, and localExploreFallback', () => {
  it('compresses large symbol spans preserving signature and highlighted lines', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line_${i + 1}_body`);
    lines[0] = 'function bigHandler(x) {';
    lines[20] = '  const targetValue = x * 2;';
    lines[39] = '}';
    const compressed = compressCodeSpan(lines, 1, 40, new Set([21]), 12);
    expect(compressed).toContain('1: function bigHandler(x) {');
    expect(compressed).toContain('21:   const targetValue = x * 2;');
    expect(compressed).toContain('省略');
    expect(compressed).toContain('40: }');
  });

  it('retrieves target symbols and 1-hop dependency context within strict budget and respects scopePath', async () => {
    const { ctx } = await createMultiModuleFixture();
    const retrieved = await retrieveCodeContext(ctx, 'Where is presetArg handled in optionDescription?', {
      scopePath: 'lib',
      budgetChars: 1600,
    });
    expect(retrieved.selectedFiles.map(f => f.path)).toContain('lib/help.js');
    expect(retrieved.selectedFiles.map(f => f.path)).toContain('lib/option.js');
    expect(retrieved.formatted).toContain('presetArg');
    expect(retrieved.formatted).not.toContain('SECRET_PRIVATE_FN');
    expect(retrieved.formatted.length).toBeLessThanOrEqual(1620);

    // explore_codebase local fallback uses hierarchical retrieval and honors scopePath
    const exploreTool = createWorkspaceTools(ctx).find(t => t.name === 'explore_codebase')!;
    const out = await exploreTool.execute('exp-1', { question: 'How does Help format presetArg?', scopePath: 'lib' }, undefined, undefined, {} as never);
    const text = (out.content[0] as { text: string }).text;
    expect(text).toContain('lib/help.js');
    expect(text).toContain('optionDescription');
    expect(text).not.toContain('SECRET_PRIVATE_FN');
    expect(text).not.toContain('tests/option.test.js');
  });
});
