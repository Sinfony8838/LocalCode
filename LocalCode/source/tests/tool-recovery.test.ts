import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Type } from 'typebox';
import { workspaceContext } from '../src/core/workspace-context.js';
import { createWorkspaceTools, type WorkspaceToolContext } from '../src/agent/tools.js';
import { projectEvent } from '../src/agent/telemetry.js';
import {
  ToolExecutionError,
  ToolLoopGuard,
  classifyToolError,
  classifyToolOutcome,
  diagnoseToolArguments,
  formatArgumentValidationError,
  type SafeToolTelemetry,
} from '../src/agent/tool-recovery/index.js';

const tempRoots: string[] = [];
afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createFixture(overrides: Partial<WorkspaceToolContext> = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-recovery-')));
  tempRoots.push(root);
  const projectPath = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  await Promise.all([
    fs.mkdir(path.join(projectPath, 'src'), { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
  ]);
  await fs.writeFile(path.join(projectPath, 'src', 'app.ts'), 'export function main() {\n  return 42;\n}\n');
  const ctx: WorkspaceToolContext = {
    ...workspaceContext(projectPath, dataDir),
    sessionId: 'rec-session',
    runId: 'rec-run',
    maxResultChars: 4000,
    approvalMode: 'full',
    emit: () => {},
    requestApproval: async () => true,
    ...overrides,
  };
  return { root, projectPath, dataDir, ctx };
}

describe('P1: Argument validation diagnostics and correction guidance', () => {
  it('ignores inherited alias properties and clears a recovered key', () => {
    const schema = Type.Object({query:Type.String()},{additionalProperties:false});
    expect(diagnoseToolArguments('search',schema,{constructor:1}).valid).toBe(false);
    const guard = new ToolLoopGuard();
    guard.afterFailure('search','k','not_found');
    guard.afterSuccess('search','k','ok');
    expect(guard.afterFailure('search','k','not_found').failCount).toBe(1);
    expect(()=>guard.beforeCall('search','k')).not.toThrow();
  });

  it('diagnoses common parameter aliases, out-of-range bounds, and wrong types', () => {
    const readSchema = Type.Object(
      {
        path: Type.String({ minLength: 1, maxLength: 500 }),
        startLine: Type.Optional(Type.Integer({ minimum: 1 })),
        maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      },
      { additionalProperties: false },
    );

    const endLineDiag = diagnoseToolArguments('read_file', readSchema, { path: 'src/app.ts', startLine: 1, endLine: 250 });
    expect(endLineDiag.valid).toBe(false);
    expect(endLineDiag.unknownKeys).toEqual(['endLine']);
    expect(endLineDiag.suggestions.join(' ')).toContain('startLine + maxLines');

    const rangeDiag = diagnoseToolArguments('read_file', readSchema, { path: 'src/app.ts', startLine: '1', maxLines: 500 });
    expect(rangeDiag.suggestions.join(' ')).toContain('整数');
    expect(rangeDiag.suggestions.join(' ')).toContain('1..200');

    const toolsMsg = formatArgumentValidationError('read_file', readSchema, { path: 'src/app.ts', endLine: 50 }, 'tools');
    expect(toolsMsg.startsWith('工具 read_file 的参数无效，未执行。')).toBe(true);
    expect(toolsMsg).toContain('允许参数：path, startLine, maxLines');
    expect(classifyToolOutcome('read_file', true, { details: {} }, toolsMsg).code).toBe('invalid_arguments');

    const strictMsg = formatArgumentValidationError('read_file', readSchema, { path: 'src/app.ts', endLine: 50 }, 'strict');
    expect(strictMsg.startsWith('Validation failed for tool "read_file":')).toBe(true);
    expect(classifyToolOutcome('read_file', true, { details: {} }, strictMsg).code).toBe('invalid_arguments');
  });

  it('suggests exact search schema names when models use pattern/glob/dir/regex aliases', async () => {
    const { ctx } = await createFixture();
    const searchTool = createWorkspaceTools(ctx).find(t => t.name === 'search')!;
    let message = '';
    try {
      await searchTool.execute('bad-search', { pattern: 'main', glob: '*.ts', dir: 'src' }, undefined, undefined, {} as never);
    } catch (err) {
      expect(err).toBeInstanceOf(ToolExecutionError);
      expect((err as ToolExecutionError).errorCode).toBe('invalid_arguments');
      message = (err as Error).message;
    }
    expect(message).toContain('"query"');
    expect(message).toContain('"includePattern"');
    expect(message).toContain('"path"');
    expect(message).toContain('缺少必填参数 "query"');
  });
});

describe('P1: Loop, recurring-failure, oscillation, and empty-search detection', () => {
  it('warns on 2nd identical failing call and trips circuit breaker on 3rd (including interleaved calls)', async () => {
    const { ctx } = await createFixture();
    const tools = createWorkspaceTools(ctx);
    const searchTool = tools.find(t => t.name === 'search')!;
    const readTool = tools.find(t => t.name === 'read_file')!;
    const editTool = tools.find(t => t.name === 'edit_file')!;

    // 1st failing search: actionable not_found error, no loop warning yet
    await expect(searchTool.execute('f1', { query: 'main', path: 'src/missing.ts' }, undefined, undefined, {} as never))
      .rejects.toThrow(/不存在/);

    // Interleave a successful read_file (previously reset lastCallKey and hid the loop!)
    await readTool.execute('r1', { path: 'src/app.ts' }, undefined, undefined, {} as never);

    // 2nd identical failing search: MUST include <loop-warning> inside the thrown error
    let secondMsg = '';
    try {
      await searchTool.execute('f2', { query: 'main', path: 'src/missing.ts' }, undefined, undefined, {} as never);
    } catch (err) {
      secondMsg = (err as Error).message;
    }
    expect(secondMsg).toContain('<loop-warning>');
    expect(secondMsg).toContain('已累计失败 2 次');

    // Interleave another read_file
    await readTool.execute('r2', { path: 'src/app.ts' }, undefined, undefined, {} as never);

    // 3rd attempt of the exact same failing call: immediately trips repeated_call circuit breaker
    let thirdErr: unknown;
    try {
      await searchTool.execute('f3', { query: 'main', path: 'src/missing.ts' }, undefined, undefined, {} as never);
    } catch (err) {
      thirdErr = err;
    }
    expect(thirdErr).toBeInstanceOf(ToolExecutionError);
    expect((thirdErr as ToolExecutionError).errorCode).toBe('repeated_call');
    expect((thirdErr as Error).message).toContain('死循环熔断');
    expect(classifyToolOutcome('search', true, { details: {} }, (thirdErr as Error).message).code).toBe('repeated_call');

    // A successful edit resets the failure history
    await editTool.execute('e1', { path: 'src/app.ts', oldText: 'return 42;', newText: 'return 43;' }, undefined, undefined, {} as never);
    await expect(searchTool.execute('f4', { query: 'main', path: 'src/missing.ts' }, undefined, undefined, {} as never))
      .rejects.toThrow(/不存在/);
  });

  it('detects alternating A<->B read oscillation and consecutive empty searches with recovery hints', async () => {
    const { projectPath, ctx } = await createFixture();
    await fs.writeFile(path.join(projectPath, 'src', 'other.ts'), 'export const b = 2;\n');
    const tools = createWorkspaceTools(ctx);
    const readTool = tools.find(t => t.name === 'read_file')!;
    const searchTool = tools.find(t => t.name === 'search')!;

    // A -> B -> A -> B -> A -> B triggers oscillation warning on 6th call
    let lastText = '';
    for (let i = 0; i < 6; i++) {
      const target = i % 2 === 0 ? 'src/app.ts' : 'src/other.ts';
      const res = await readTool.execute(`osc-${i}`, { path: target }, undefined, undefined, {} as never);
      lastText = (res.content[0] as { text: string }).text;
    }
    expect(lastText).toContain('<loop-warning>');
    expect(lastText).toContain('交替');

    // 3 consecutive empty searches with different queries inject <recovery-hint> without throwing
    const s1 = await searchTool.execute('e1', { query: 'NONEXISTENT_A' }, undefined, undefined, {} as never);
    const s2 = await searchTool.execute('e2', { query: 'NONEXISTENT_B' }, undefined, undefined, {} as never);
    const s3 = await searchTool.execute('e3', { query: 'NONEXISTENT_C' }, undefined, undefined, {} as never);
    expect((s1.content[0] as { text: string }).text).not.toContain('<recovery-hint>');
    expect((s2.content[0] as { text: string }).text).not.toContain('<recovery-hint>');
    expect((s3.content[0] as { text: string }).text).toContain('<recovery-hint>');
  });

  it('gives non-blocking recovery hints on varying-arg error streaks without breaking step budgets', () => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 4; i++) {
      const key = `list_files:{"path":"dir-${i}"}`;
      expect(() => guard.beforeCall('list_files', key)).not.toThrow();
      const res = guard.afterFailure('list_files', key, 'not_found');
      if (i < 2) expect(res.warning).toBeUndefined();
      else expect(res.warning).toContain('<recovery-hint>');
    }
  });
});

describe('P1: Cross-tool path_type guidance, beforeTool ordering, and privacy-safe telemetry', () => {
  it('returns actionable path_type errors for read_file/read_outline on directory and list_files on file', async () => {
    const { ctx } = await createFixture();
    const tools = createWorkspaceTools(ctx);
    const readTool = tools.find(t => t.name === 'read_file')!;
    const outlineTool = tools.find(t => t.name === 'read_outline')!;
    const listTool = tools.find(t => t.name === 'list_files')!;

    for (const [tool, args, expectedHint] of [
      [readTool, { path: 'src' }, 'list_files'],
      [outlineTool, { path: 'src' }, 'list_files'],
      [listTool, { path: 'src/app.ts' }, 'read_file'],
    ] as const) {
      let err: unknown;
      try {
        await tool.execute('pt', args, undefined, undefined, {} as never);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ToolExecutionError);
      expect((err as ToolExecutionError).errorCode).toBe('path_type');
      expect((err as Error).message).toContain(expectedHint);
      expect(classifyToolOutcome(tool.name, true, { details: {} }, (err as Error).message).code).toBe('path_type');
    }

    // read_file out-of-range startLine gives actionable range bounds and empty: true
    const oob = await readTool.execute('oob', { path: 'src/app.ts', startLine: 99 }, undefined, undefined, {} as never);
    expect((oob.content[0] as { text: string }).text).toContain('startLine 设为 1..');
    expect(oob.details).toMatchObject({ code: 'ok', empty: true });
  });

  it('invokes beforeTool before any file read/resolution and emits strictly desensitized telemetry', async () => {
    const outcomes: SafeToolTelemetry[] = [];
    const beforeCalls: string[] = [];
    const { root, ctx } = await createFixture({
      onToolOutcome: o => outcomes.push(o),
      beforeTool: name => {
        beforeCalls.push(name);
        if (name === 'search' && beforeCalls.length > 3) {
          throw new Error('超出只读探索范围。');
        }
      },
    });
    const tools = createWorkspaceTools(ctx);
    const searchTool = tools.find(t => t.name === 'search')!;

    await searchTool.execute('t1', { query: 'main', path: 'src/app.ts' }, undefined, undefined, {} as never);
    await searchTool.execute('t2', { query: 'NEVER_MATCH_SECRET_TOKEN', path: 'src/app.ts' }, undefined, undefined, {} as never);
    await expect(searchTool.execute('t3', { query: '[bad', isRegex: true }, undefined, undefined, {} as never)).rejects.toThrow();
    await expect(searchTool.execute('t4', { query: 'main', path: 'src/app.ts' }, undefined, undefined, {} as never)).rejects.toThrow(/探索范围/);

    expect(beforeCalls).toEqual(['search', 'search', 'search', 'search']);
    expect(outcomes.map(o => o.code)).toEqual(['ok', 'no_results', 'invalid_regex', 'permission_denied']);

    const serialized = JSON.stringify(outcomes);
    for (const forbidden of [root, 'src/app.ts', 'NEVER_MATCH_SECRET_TOKEN', '[bad', 'return 42']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('keeps error classification parity across classifyToolError, classifyToolOutcome, and telemetry.projectEvent', () => {
    const cases: Array<[string, Error, string]> = [
      ['search', new ToolExecutionError('invalid_arguments', '工具 search 的参数无效，未执行。'), 'invalid_arguments'],
      ['search', new ToolExecutionError('path_type', '目标路径不是目录。'), 'path_type'],
      ['search', new ToolExecutionError('not_found', '目标路径不存在。'), 'not_found'],
      ['search', new ToolExecutionError('invalid_regex', '正则表达式无效。'), 'invalid_regex'],
      ['search', new ToolExecutionError('permission_denied', '权限不足，拒绝访问。'), 'permission_denied'],
      ['search', new ToolExecutionError('repeated_call', '完全相同的工具调用触发死循环熔断。'), 'repeated_call'],
      ['search', new Error('本轮工具调用预算已耗尽，达到调用上限。'), 'budget_exhausted'],
    ];
    for (const [toolName, err, expected] of cases) {
      expect(classifyToolError(err)).toBe(expected);
      const outcome = classifyToolOutcome(toolName, true, { details: {} }, err.message);
      expect(outcome.code).toBe(expected);
      expect(projectEvent({ type: 'tool_end', actor: 'parent', toolId: 'p1', toolName, isError: true, code: outcome.code }))
        .toMatchObject({ code: expected, toolName, isError: true });
    }
  });

  it('suppresses repeated deterministic failures across varying args while preserving first correction opportunity', async () => {
    const { ctx } = await createFixture();
    const tools = createWorkspaceTools(ctx);
    const searchTool = tools.find(t => t.name === 'search')!;

    // 1st not_found on missing path: actionable message, NO <loop-warning>
    let firstMsg = '';
    try {
      await searchTool.execute('s1', { query: 'alpha', path: 'src/missing.ts' }, undefined, undefined, {} as never);
    } catch (e) {
      firstMsg = (e as Error).message;
    }
    expect(firstMsg).toContain('未自动扩大范围');
    expect(firstMsg).not.toContain('<loop-warning>');

    // 2nd not_found on normalized same path (./src/missing.ts) with DIFFERENT query: warns
    let secondMsg = '';
    try {
      await searchTool.execute('s2', { query: 'beta', path: './src/missing.ts' }, undefined, undefined, {} as never);
    } catch (e) {
      secondMsg = (e as Error).message;
    }
    expect(secondMsg).toContain('<loop-warning>');

    // 3rd attempt on same missing path with yet another query: trips repeated_call
    await expect(
      searchTool.execute('s3', { query: 'gamma', path: 'src/missing.ts' }, undefined, undefined, {} as never),
    ).rejects.toMatchObject({ name: 'ToolExecutionError', errorCode: 'repeated_call' });

    // Different valid path is NOT suppressed
    const valid = await searchTool.execute('s4', { query: 'main', path: 'src/app.ts' }, undefined, undefined, {} as never);
    expect((valid.content[0] as { text: string }).text).toContain('src/app.ts:1:');

    // Switching invalid regex to literal is NOT suppressed
    await expect(searchTool.execute('r1', { query: '[unclosed', isRegex: true, path: 'src' }, undefined, undefined, {} as never))
      .rejects.toMatchObject({ errorCode: 'invalid_regex' });
    await expect(searchTool.execute('r2', { query: '[unclosed', isRegex: true, path: 'src/app.ts' }, undefined, undefined, {} as never))
      .rejects.toMatchObject({ errorCode: 'invalid_regex' });
    await expect(searchTool.execute('r3', { query: '[unclosed', isRegex: true, path: 'src/app.ts' }, undefined, undefined, {} as never))
      .rejects.toMatchObject({ errorCode: 'repeated_call' });
    const literal = await searchTool.execute('r4', { query: '[unclosed', isRegex: false, path: 'src/app.ts' }, undefined, undefined, {} as never);
    expect(literal.details).toMatchObject({ code: 'no_results', empty: true });
  });

  it('tracks repeated invalid_arguments without warning on the first correction attempt', async () => {
    const { ctx } = await createFixture();
    const searchTool = createWorkspaceTools(ctx).find(t => t.name === 'search')!;

    let msg1 = '';
    try {
      await searchTool.execute('ia1', { pattern: 'main' }, undefined, undefined, {} as never);
    } catch (e) {
      msg1 = (e as Error).message;
    }
    expect(msg1).toContain('参数无效');
    expect(msg1).not.toContain('<loop-warning>');

    let msg2 = '';
    try {
      await searchTool.execute('ia2', { pattern: 'main' }, undefined, undefined, {} as never);
    } catch (e) {
      msg2 = (e as Error).message;
    }
    expect(msg2).toContain('<loop-warning>');

    await expect(searchTool.execute('ia3', { pattern: 'main' }, undefined, undefined, {} as never))
      .rejects.toMatchObject({ errorCode: 'repeated_call' });
  });

  it('diagnoses search.mode mistakes, nested edits aliases, and array minItems bounds', () => {
    const searchSchema = Type.Object(
      {
        query: Type.String({ minLength: 1 }),
        mode: Type.Optional(Type.Union([Type.Literal('content'), Type.Literal('path')])),
      },
      { additionalProperties: false },
    );
    expect(diagnoseToolArguments('search', searchSchema, { query: 'x', mode: 'regex' }).suggestions.join(' '))
      .toContain('isRegex: true');
    expect(diagnoseToolArguments('search', searchSchema, { query: 'x', mode: 'files' }).suggestions.join(' '))
      .toContain('mode: "path"');

    const editSchema = Type.Object(
      {
        path: Type.String({ minLength: 1 }),
        edits: Type.Optional(Type.Array(Type.Object({
          oldText: Type.String({ minLength: 1 }),
          newText: Type.String(),
        }, { additionalProperties: false }), { minItems: 1 })),
      },
      { additionalProperties: false },
    );
    expect(diagnoseToolArguments('edit_file', editSchema, { path: 'a.ts', edits: [] }).suggestions.join(' '))
      .toContain('至少需要 1 项');
    expect(diagnoseToolArguments('edit_file', editSchema, { path: 'a.ts', edits: [{ old_text: 'a', new_text: 'b' }] }).suggestions.join(' '))
      .toContain('"oldText"');
  });
});
