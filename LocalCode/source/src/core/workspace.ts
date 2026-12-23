import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspaceBoundary, privateStoragePath, pathKey, isWorkspaceAccessError, WorkspaceAccessError, type WorkspaceContext } from './workspace-context.js';
import type { ChangeCheckpointPreview, ChangeView, FileEntry, FileView, ToolRecord } from '../shared/contracts.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CHECKPOINT_BYTES = 128 * 1024;
const DISPLAY_CHARS = 200_000;
const ignored = new Set(['.git', 'node_modules', '.next', '.venv', 'venv', 'dist', 'build', 'coverage', 'models', 'runtime', '$recycle.bin']);
const locks = new Map<string, Promise<unknown>>();
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');

/** File identity follows the supported Windows filesystem; keep display spelling separately. */
export function workspacePathKey(relative: string): string {
  const value = relative.replaceAll('\\', '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function safeId(id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new Error('无效的会话或任务标识。');
  return id;
}
function inside(root: string, candidate: string) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
export function normalizeRelative(input: string, allowEmpty = false): string {
  if (typeof input !== 'string' || input.includes('\0') || path.isAbsolute(input) || /^[a-z]:/i.test(input) || input.startsWith('\\\\') || input.includes(':')) {
    throw new Error('只允许所选项目内的相对路径。');
  }
  const pieces = input.replaceAll('\\', '/').split('/').filter(p => p !== '' && p !== '.');
  if (pieces.includes('..')) throw new Error('不允许路径穿越（..）。');
  if (pieces.some(p => p.toLowerCase() === '.git')) throw new Error('不允许直接访问或修改 .git 内部文件。');
  if (pieces.some(p => /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('路径含 Windows 保留名称。');
  if (!pieces.length && !allowEmpty) throw new Error('文件路径不能为空。');
  return pieces.join('/');
}
export async function resolveWorkspacePath(ctx: WorkspaceContext, relative: string, options: { allowMissing?: boolean; directory?: boolean; write?: boolean } = {}): Promise<{ root: string; absolute: string; relative: string }> {
  const rel = normalizeRelative(relative, options.directory === true);
  const { root, rejectProtected } = await workspaceBoundary(ctx);
  const absolute = path.resolve(root, rel);
  rejectProtected(absolute);
  if (!inside(root, absolute)) throw new WorkspaceAccessError('路径超出所选项目。');
  let cursor = root;
  let missing = false;
  for (const part of rel.split('/').filter(Boolean)) {
    cursor = path.join(cursor, part);
    rejectProtected(cursor);
    if (missing) continue;
    try {
      const resolved = await fs.realpath(cursor);
      rejectProtected(resolved);
      if (!inside(root, resolved)) throw new WorkspaceAccessError('目录链接或符号链接指向项目外，已拒绝访问。');
      if (path.relative(root, resolved).split(path.sep).some(p => p.toLowerCase() === '.git')) throw new WorkspaceAccessError('链接指向受保护的 .git 目录。');
      const stat = await fs.stat(cursor);
      if (stat.isFile() && stat.nlink > 1) throw new WorkspaceAccessError('拒绝访问存在多个硬链接的文件。');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && options.allowMissing) {
        // realpath also returns ENOENT for a dangling junction. It must never
        // become a writable "missing parent" whose target is outside the root.
        const entry = await fs.lstat(cursor).catch((statError: NodeJS.ErrnoException) => {
          if (statError.code === 'ENOENT') return null;
          throw statError;
        });
        if (entry) throw new WorkspaceAccessError('路径包含无法解析的目录链接，已拒绝访问。');
        missing = true;
      }
      else throw error;
    }
  }
  if (!options.allowMissing) {
    const stat = await fs.stat(absolute);
    if (options.directory && !stat.isDirectory()) throw new Error('路径不是目录。');
    if (!options.directory && !stat.isFile()) throw new Error('路径不是普通文件。');
  }
  return { root, absolute, relative: rel };
}
function visible(name: string) { return !ignored.has(name.toLowerCase()) && !/^\.env(?:\.|$)/i.test(name); }
function decode(buffer: Buffer) {
  if (buffer.includes(0)) throw new Error('不支持读写二进制文件。');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer); }
  catch { throw new Error('文件不是有效 UTF-8 文本，未进行修改。'); }
}
async function readBytes(ctx: WorkspaceContext, relative: string, missing = false): Promise<Buffer | null> {
  const target = await resolveWorkspacePath(ctx, relative, { allowMissing: missing });
  try {
    const stat = await fs.stat(target.absolute);
    if (!stat.isFile()) throw new Error('路径不是普通文件。');
    if (stat.size > MAX_FILE_BYTES) throw new Error('文件超过 2MiB，请选择较小的源文件。');
    const bytes = await fs.readFile(target.absolute);
    if (bytes.length > MAX_FILE_BYTES) throw new Error('文件在读取时超过了大小限制。');
    return bytes;
  } catch (error) { if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export async function readWorkspaceText(ctx: WorkspaceContext, relative: string): Promise<string> {
  return decode((await readBytes(ctx, relative))!);
}
export async function listWorkspaceFiles(ctx: WorkspaceContext, directory = '', limit = 500): Promise<FileEntry[]> {
  const target = await resolveWorkspacePath(ctx, directory, { directory: true });
  const { rejectProtected } = await workspaceBoundary(ctx);
  const entries = await fs.readdir(target.absolute, { withFileTypes: true });
  const result: FileEntry[] = [];
  for (const entry of entries) {
    if (!visible(entry.name)) continue;
    const rel = [target.relative, entry.name].filter(Boolean).join('/');
    try {
      normalizeRelative(rel);
      const childAbs = path.join(target.absolute, entry.name);
      rejectProtected(childAbs);
      // Automatic discovery must not follow a junction to a sibling outside
      // the selected subtree. Explicit paths still use resolveWorkspacePath.
      if (entry.isSymbolicLink()) continue;
      const stat = await fs.stat(childAbs);
      if (stat.isFile() && stat.nlink > 1) continue;
      if (!stat.isDirectory() && !stat.isFile()) continue;
      result.push({ path: rel, name: entry.name, directory: stat.isDirectory() });
    } catch { /* Unsafe/unreadable links are omitted from automatic discovery. */ }
  }
  return result.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN')).slice(0, limit);
}
export async function walkWorkspaceFiles(ctx: WorkspaceContext, directory = '', maxFiles = 1500, maxDirs = 2000): Promise<string[]> {
  const queue = [directory]; const seen = new Set<string>(); const result: string[] = [];
  while (queue.length && result.length < maxFiles && seen.size < maxDirs) {
    const dir = queue.shift()!;
    const resolved = await resolveWorkspacePath(ctx, dir, { directory: true });
    const actual = (await fs.realpath(resolved.absolute)).toLowerCase();
    if (seen.has(actual)) continue;
    seen.add(actual);
    for (const entry of await listWorkspaceFiles(ctx, dir, Math.max(500, maxFiles))) {
      if (entry.directory) queue.push(entry.path); else result.push(entry.path);
      if (result.length >= maxFiles) break;
    }
  }
  return result;
}
export async function readWorkspaceFile(ctx: WorkspaceContext, relativePath: string): Promise<FileView> {
  const rel = path.isAbsolute(relativePath) ? path.resolve(relativePath) : normalizeRelative(relativePath);
  const content = await readWorkspaceText(ctx, rel);
  return { path: rel, content: content.slice(0, DISPLAY_CHARS), truncated: content.length > DISPLAY_CHARS };
}
interface ChangeRecord { path: string; projectPath: string; displayPath?: string; resourceProof?: string; runId: string; before: string | null; after: string; afterHash: string; pending: boolean }
const recordHash = (record: ChangeRecord) => hash(Buffer.from(JSON.stringify([record.path, record.projectPath, record.runId, record.before, record.after, record.afterHash, record.pending])));
interface CheckpointRecord { id: string; approvedAt: string; previous: ChangeRecord; approved: string; approvedHash: string }
// Per-operation receipts are separate from the cumulative undo and per-run snapshots.
// The latter deliberately collapse A -> B -> C into A -> C and cannot prove that B existed.
interface WriteReceipt {
  version: 1; sessionId: string; runId: string; toolCallId: string; path: string; root: string;
  beforeHash: string | null; afterHash: string; inputHash: string; workspaceId: string; beforeId: string | null;
  phase: 'prepared' | 'replacing' | 'applied'; proof: string;
}
interface Journal { version: 1; records: ChangeRecord[]; runRecords?: ChangeRecord[]; checkpoints?: CheckpointRecord[]; operations?: WriteReceipt[] }
const receiptProof = (key: Buffer, op: WriteReceipt) => createHmac('sha256', key).update(JSON.stringify([
  'write-v1', op.sessionId, op.runId, op.toolCallId, op.path, op.root, op.beforeHash, op.afterHash, op.inputHash,
  op.workspaceId, op.beforeId, op.phase,
])).digest('hex');
async function fileIdentity(file: string, directory = false): Promise<string> {
  const st = await fs.stat(file, { bigint: true });
  return [st.dev, st.ino, st.birthtimeNs, ...(directory ? [] : [st.mtimeNs, st.ctimeNs])].join(':');
}
function operationInput(value: unknown): string {
  return hash(Buffer.from(JSON.stringify(value ?? null, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)));
}
function journalPath(dataDir: string, sessionId: string) { return path.join(dataDir, 'changes', safeId(sessionId), 'index.json'); }
async function loadJournal(ctx: WorkspaceContext, sessionId: string): Promise<Journal> {
  await workspaceBoundary(ctx);
  let text: string;
  try {
    text = await fs.readFile(await privateStoragePath(ctx.dataDir, `changes/${safeId(sessionId)}/index.json`), 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] }; throw error; }
  const parsed = JSON.parse(text) as Journal;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) throw new WorkspaceAccessError('修改记录格式无效，原记录已保留。');
  await validateJournal(ctx, sessionId, parsed);
  return parsed;
}

async function validateJournal(ctx: WorkspaceContext, sessionId: string, journal: Journal): Promise<void> {
  if ((journal.runRecords !== undefined && !Array.isArray(journal.runRecords)) || (journal.checkpoints !== undefined && !Array.isArray(journal.checkpoints))) throw new WorkspaceAccessError('修改记录格式无效，原记录已保留。');
  const records = [...journal.records, ...(journal.runRecords ?? []), ...(journal.checkpoints ?? []).map(checkpoint => checkpoint?.previous)];
  // Complete metadata preflight before reading any project content or exposing saved bytes.
  for (const record of records) {
    if (!record || typeof record.path !== 'string' || typeof record.projectPath !== 'string' || !path.isAbsolute(record.projectPath)
      || typeof record.runId !== 'string'
      || !/^[a-zA-Z0-9_-]{1,120}$/.test(record.runId) || typeof record.after !== 'string'
      || (record.before !== null && typeof record.before !== 'string') || typeof record.afterHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(record.afterHash) || typeof record.pending !== 'boolean') {
      throw new WorkspaceAccessError('修改记录与已登记项目不一致或格式无效，已拒绝操作；原记录已保留。');
    }
    try { normalizeRelative(record.path); }
    catch { throw new WorkspaceAccessError('修改记录包含无效项目路径，已拒绝操作；原记录已保留。'); }
    for (const encoded of [record.before, record.after]) {
      if (encoded === null) continue;
      if (encoded.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 || Buffer.from(encoded, 'base64').toString('base64') !== encoded) {
        throw new WorkspaceAccessError('修改记录的文件内容编码或大小无效，原记录已保留。');
      }
    }
    if (hash(Buffer.from(record.after, 'base64')) !== record.afterHash) throw new WorkspaceAccessError('修改记录内容校验失败，原记录已保留。');
  }
  for (const record of records) {
    if (pathKey(record.projectPath) !== pathKey(ctx.projectPath)) {
      const key = record.resourceProof ? await resourceKey(ctx.dataDir, sessionId, false) : undefined;
      if (!key || !record.resourceProof || record.resourceProof !== resourceProof(key, ctx, sessionId, record)) throw new WorkspaceAccessError('修改记录与已登记项目不一致，原记录已保留。');
    }
    const expectedDisplay = pathKey(record.projectPath) === pathKey(ctx.projectPath) ? record.path : path.resolve(record.projectPath, record.path);
    if (record.displayPath !== undefined && record.displayPath !== expectedDisplay) throw new WorkspaceAccessError('修改记录的显示路径与资源不一致。');
    await resolveWorkspacePath(recordWorkspace(ctx, record), record.path, { allowMissing: true });
  }
}

function recordWorkspace(ctx: WorkspaceContext, record: ChangeRecord): WorkspaceContext { return { ...ctx, projectPath: record.projectPath }; }
function displayPath(record: ChangeRecord) { return record.displayPath ?? record.path; }
function resourceProof(key: Buffer, ctx: WorkspaceContext, sessionId: string, record: Pick<ChangeRecord, 'projectPath' | 'path'>) {
  return createHmac('sha256', key).update(JSON.stringify([pathKey(ctx.projectPath), sessionId, pathKey(record.projectPath), record.path])).digest('hex');
}
async function resourceKey(dataDir: string, sessionId: string, create: boolean): Promise<Buffer | undefined> {
  const file = await privateStoragePath(dataDir, `changes/${safeId(sessionId)}/resource.key`);
  if (create) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await privateStoragePath(dataDir, `changes/${safeId(sessionId)}/resource.key`);
    try { await fs.writeFile(file, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  try { const key = await fs.readFile(file); if (key.length !== 32) throw new WorkspaceAccessError('外部文件授权记录无效。'); return key; }
  catch (error) { if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
}

async function atomicJson(file: string, value: unknown, dataDir: string) {
  const relative = path.relative(dataDir, file);
  file = await privateStoragePath(dataDir, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await privateStoragePath(dataDir, relative);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx');
    try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    // Windows can briefly deny replacement while another process is reading the index.
    // Retry only this private, already-fsynced rename, never a project write or an undo.
    for (let attempt = 0; ; attempt++) {
      await privateStoragePath(dataDir, relative);
      try { await fs.rename(temp, file); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (2 ** attempt)));
      }
    }
  } finally { await fs.unlink(temp).catch(() => {}); }
}
async function locked<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  locks.set(key, next);
  try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
}
async function atomicWorkspaceWrite(ctx: WorkspaceContext, relative: string, bytes: Buffer, beforeReplace?: () => Promise<void>) {
  let target = await resolveWorkspacePath(ctx, relative, { allowMissing: true, write: true });
  await fs.mkdir(path.dirname(target.absolute), { recursive: true });
  target = await resolveWorkspacePath(ctx, relative, { allowMissing: true, write: true });
  const temp = path.join(path.dirname(target.absolute), `.localcode-${randomUUID()}.tmp`);
  await fs.writeFile(temp, bytes, { flag: 'wx' });
  try {
    await resolveWorkspacePath(ctx, relative, { allowMissing: true, write: true });
    await beforeReplace?.();
    await fs.rename(temp, target.absolute);
  } finally { await fs.unlink(temp).catch(() => {}); }
}
export async function writeWorkspaceText(input: WorkspaceContext & { sessionId: string; runId: string; relativePath: string; content: string; expectedText?: string; resourceRoot?: string; displayPath?: string; toolCallId?: string; toolInput?: unknown; recoveryRuns?: string[] }): Promise<void> {
  const rel = normalizeRelative(input.relativePath);
  const targetContext = { ...input, projectPath: input.resourceRoot ?? input.projectPath };
  if (typeof input.content !== 'string' || input.content.includes('\0')) throw new Error('只允许写入文本内容。');
  const nextBytes = Buffer.from(input.content, 'utf8');
  if (nextBytes.length > MAX_FILE_BYTES) throw new Error('写入内容超过 2MiB 限制。');
  const file = journalPath(input.dataDir, input.sessionId);
  return locked(file, async () => {
    await resolveWorkspacePath(targetContext, rel, { allowMissing: true, write: true });
    const original = await loadJournal(input, input.sessionId);
    const before = await readBytes(targetContext, rel, true);
    if (before) decode(before);
    if (input.expectedText !== undefined && (before === null || decode(before) !== input.expectedText)) throw new Error('文件自读取后已变化，未覆盖，请重新读取。');
    const journal: Journal = structuredClone(original);
    const canonicalRoot = await fs.realpath(targetContext.projectPath);
    const key = workspacePathKey(path.resolve(canonicalRoot, rel));
    const existing = journal.records.find(r => workspacePathKey(path.resolve(r.projectPath, r.path)) === key);
    const inputHash = operationInput(input.toolInput ?? { content: input.content });
    if (input.recoveryRuns?.length && journal.operations?.some(op => input.recoveryRuns!.includes(op.runId)
      && workspacePathKey(path.resolve(op.root, op.path)) === key && op.inputHash === inputHash)) {
      throw new Error('该文件操作已完成，请读取当前内容，不要重复执行。');
    }
    if (existing && (before === null || hash(before) !== existing.afterHash)) throw new Error('文件包含本任务之外的新修改；请先结束任务，再在“修改”面板预览并确认当前内容为新起点，或新建会话。');
    const record: ChangeRecord = {
      path: existing?.path ?? rel, projectPath: canonicalRoot, ...(input.displayPath ? { displayPath: input.displayPath } : {}), runId: safeId(input.runId),
      before: existing ? existing.before : before?.toString('base64') ?? null,
      after: nextBytes.toString('base64'), afterHash: hash(nextBytes), pending: true,
    };
    if (pathKey(canonicalRoot) !== pathKey(input.projectPath)) record.resourceProof = resourceProof((await resourceKey(input.dataDir, input.sessionId, true))!, input, input.sessionId, record);
    // Keep each round's first bytes independently from the cumulative undo baseline.
    // A later round touching the same file must not rewrite earlier round evidence.
    const runExisting = journal.runRecords?.find(r => r.runId === input.runId && workspacePathKey(path.resolve(r.projectPath, r.path)) === key);
    const runRecord: ChangeRecord = { ...record, path: runExisting?.path ?? record.path, before: runExisting ? runExisting.before : before?.toString('base64') ?? null };
    journal.runRecords = [...(journal.runRecords ?? []).filter(r => r.runId !== input.runId || workspacePathKey(path.resolve(r.projectPath, r.path)) !== key), runRecord];
    journal.records = journal.records.filter(r => workspacePathKey(path.resolve(r.projectPath, r.path)) !== key);
    journal.records.push(record);
    let op: WriteReceipt | undefined;
    let signingKey: Buffer | undefined;
    if (input.toolCallId && pathKey(canonicalRoot) === pathKey(input.projectPath)) {
      signingKey = (await resourceKey(input.dataDir, input.sessionId, true))!;
      op = { version: 1, sessionId: input.sessionId, runId: record.runId, toolCallId: input.toolCallId, path: record.path,
        root: canonicalRoot, beforeHash: before ? hash(before) : null, afterHash: record.afterHash, inputHash,
        workspaceId: await fileIdentity(canonicalRoot, true), beforeId: before ? await fileIdentity(path.resolve(canonicalRoot, rel)) : null,
        phase: 'prepared', proof: '' };
      op.proof = receiptProof(signingKey, op);
      (journal.operations ??= []).push(op);
    }
    await atomicJson(file, journal, input.dataDir);
    try {
      await atomicWorkspaceWrite(targetContext, rel, nextBytes, async () => {
        if (op && signingKey) {
          op.phase = 'replacing'; op.proof = receiptProof(signingKey, op);
          await atomicJson(file, journal, input.dataDir);
        }
        const current = await readBytes(targetContext, rel, true);
        if ((current ? hash(current) : null) !== (before ? hash(before) : null)) throw new Error('文件在保存前发生变化，已取消写入。');
      });
      if (op && signingKey) { op.phase = 'applied'; op.proof = receiptProof(signingKey, op); }
      record.pending = false;
      runRecord.pending = false;
      await atomicJson(file, journal, input.dataDir);
    } catch (error) {
      const current = await readBytes(targetContext, rel, true).catch(() => undefined);
      if (current !== undefined && (current ? hash(current) : null) === (before ? hash(before) : null)) await atomicJson(file, original, input.dataDir);
      throw error;
    }
  });
}
export class RecoveryReview extends Error {
  constructor(public reason: 'missing' | 'conflict' | 'command' | 'workspace', public file?: string) {
    super('Recovery requires review');
  }
}

/** Called only after explicit desktop admission. No model, command or external path may be replayed here. */
export async function recoverInterruptedWrites(ctx: WorkspaceContext, sessionId: string, runIds: string[], tools: ToolRecord[], check: () => void,
  authorize: (file: string) => Promise<void>) {
  const file = journalPath(ctx.dataDir, sessionId);
  return locked(file, async () => {
    const calls = tools.filter(t => runIds.includes(t.runId));
    const commands = ['powershell', 'start_background_command', 'stop_process', 'poll_process_output'];
    if (calls.some(t => commands.includes(t.name) && t.status !== 'completed')) throw new RecoveryReview('command');
    const writes = calls.filter(t => t.name === 'edit_file' || t.name === 'write_file');
    const journal = await loadJournal(ctx, sessionId);
    const operations = (journal.operations ?? []).filter(op => runIds.includes(op.runId));
    const key = await resourceKey(ctx.dataDir, sessionId, false);
    const { root } = await workspaceBoundary(ctx);
    const workspaceId = await fileIdentity(root, true);
    const latest = new Map<string, WriteReceipt>();
    // No inference from the aggregated undo baseline, including for old sessions.
    for (const op of operations) {
      if (!key || op.version !== 1 || op.sessionId !== sessionId || receiptProof(key, op) !== op.proof
        || pathKey(op.root) !== pathKey(root) || op.workspaceId !== workspaceId) throw new RecoveryReview('workspace');
      const name = workspacePathKey(normalizeRelative(op.path));
      const prior = latest.get(name);
      if (prior && (prior.phase !== 'applied' || prior.afterHash !== op.beforeHash)) throw new RecoveryReview('missing', op.path);
      latest.set(name, op);
    }
    for (const call of writes) {
      const matching = operations.filter(op => op.runId === call.runId && op.toolCallId === call.id);
      const target = (call.args as {path?: unknown} | null)?.path;
      if (matching.length !== 1 || typeof target !== 'string' || path.isAbsolute(target)
        || workspacePathKey(normalizeRelative(target)) !== workspacePathKey(matching[0].path)) {
        throw new RecoveryReview('missing', typeof target === 'string' ? target : undefined);
      }
    }
    if (operations.some(op => !writes.some(t => t.runId === op.runId && t.id === op.toolCallId))) throw new RecoveryReview('missing');
    if (journal.runRecords?.some(r => runIds.includes(r.runId) && !operations.some(op => op.runId === r.runId && workspacePathKey(op.path) === workspacePathKey(r.path)))) {
      throw new RecoveryReview('missing');
    }
    const plans: { op: WriteReceipt; record: ChangeRecord; run: ChangeRecord; apply: boolean }[] = [];
    for (const [name, op] of latest) {
      const matches = (r: ChangeRecord) => r.runId === op.runId && pathKey(r.projectPath) === pathKey(root)
        && workspacePathKey(r.path) === name && r.afterHash === op.afterHash && r.pending === (op.phase !== 'applied');
      const record = journal.records.find(matches), run = journal.runRecords?.find(matches);
      if (!record || !run) throw new RecoveryReview('conflict', op.path);
      const current = await readBytes(ctx, op.path, true);
      const observed = current ? hash(current) : null;
      const apply = observed !== op.afterHash;
      // Before the replace marker we know the rename could never have occurred. Once the
      // marker exists even identical old bytes could be a user's deliberate rollback.
      if (apply && (op.phase !== 'prepared' || observed !== op.beforeHash ||
        (current && await fileIdentity(path.resolve(root, op.path)) !== op.beforeId))) throw new RecoveryReview('conflict', op.path);
      plans.push({ op, record, run, apply });
    }
    if (plans.filter(p => p.apply).length > 1) throw new RecoveryReview('missing');
    // Complete all checks before mutating anything. Sequential file tools can leave only one
    // outstanding replacement. A second interruption uses the same signed receipt.
    for (const { op, record, run, apply } of plans) {
      if (op.phase === 'applied') continue;
      check();
      if (apply) {
        const target = await resolveWorkspacePath(ctx,op.path,{allowMissing:true,write:true});
        await authorize(target.absolute);
        check();
        const bytes = Buffer.from(record.after, 'base64');
        decode(bytes);
        await atomicWorkspaceWrite(ctx, op.path, bytes, async () => {
          check();
          op.phase = 'replacing'; op.proof = receiptProof(key!, op);
          await atomicJson(file, journal, ctx.dataDir);
          const current = await readBytes(ctx, op.path, true);
          if ((current ? hash(current) : null) !== op.beforeHash || await fileIdentity(root, true) !== op.workspaceId ||
            (current && await fileIdentity(path.resolve(root, op.path)) !== op.beforeId)) throw new RecoveryReview('conflict', op.path);
          check();
        });
      }
      const result = await readBytes(ctx, op.path, true);
      if (!result || hash(result) !== op.afterHash) throw new RecoveryReview('conflict', op.path);
      record.pending = run.pending = false;
      op.phase = 'applied'; op.proof = receiptProof(key!, op);
      await atomicJson(file, journal, ctx.dataDir);
    }
    return { verified: plans.map(p => p.op.path), repaired: plans.filter(p => p.apply).map(p => p.op.path) };
  });
}

export async function getRunToolChanges(ctx: WorkspaceContext, sessionId: string, runId: string): Promise<Array<{ path: string; projectPath: string; relativePath: string; before: string | null; after: string; pending: boolean }>> {
  const journal = await loadJournal(ctx, sessionId);
  return (journal.runRecords ?? []).filter(record => record.runId === runId).map(record => ({
    path: displayPath(record), projectPath: record.projectPath, relativePath: record.path, before: record.before === null ? null : decode(Buffer.from(record.before, 'base64')),
    after: decode(Buffer.from(record.after, 'base64')), pending: record.pending,
  }));
}
export async function getChanges(ctx: WorkspaceContext, sessionId: string): Promise<ChangeView[]> {
  const journal = await loadJournal(ctx, sessionId);
  return Promise.all(journal.records.map(async record => {
    let conflict = record.pending;
    try { const current = await readBytes(recordWorkspace(ctx, record), record.path, true); conflict ||= !current || hash(current) !== record.afterHash; }
    catch (error) { if (isWorkspaceAccessError(error)) throw error; conflict = true; }
    return { path: displayPath(record), before: record.before === null ? '' : decode(Buffer.from(record.before, 'base64')), after: decode(Buffer.from(record.after, 'base64')), created: record.before === null, conflict, runId: record.runId };
  }));
}
export async function undoChange(ctx: WorkspaceContext, sessionId: string, relativePath: string): Promise<void> {
  const rel = path.isAbsolute(relativePath) ? path.resolve(relativePath) : normalizeRelative(relativePath); const file = journalPath(ctx.dataDir, sessionId);
  return locked(file, async () => {
    const journal = await loadJournal(ctx, sessionId);
    const record = journal.records.find(r => workspacePathKey(displayPath(r)) === workspacePathKey(rel));
    if (!record) throw new Error('没有找到此文件的修改记录。');
    const target = await resolveWorkspacePath(recordWorkspace(ctx, record), record.path, { write: true });
    const current = await readBytes(recordWorkspace(ctx, record), record.path);
    if (!current || hash(current) !== record.afterHash) throw new Error('撤销冲突：文件已被再次修改，当前内容已保留。');
    if (record.before === null) await fs.unlink(target.absolute);
    else await atomicWorkspaceWrite(recordWorkspace(ctx, record), record.path, Buffer.from(record.before, 'base64'));
    journal.records = journal.records.filter(r => r !== record);
    await atomicJson(file, journal, ctx.dataDir);
  });
}

/** UI-only review: return every byte as bounded, valid UTF-8, never a truncated approval. */
export async function previewChangeCheckpoint(ctx: WorkspaceContext, sessionId: string, relativePath: string): Promise<ChangeCheckpointPreview> {
  const rel = path.isAbsolute(relativePath) ? path.resolve(relativePath) : normalizeRelative(relativePath);
  return locked(journalPath(ctx.dataDir, sessionId), async () => {
    const journal = await loadJournal(ctx, sessionId);
    const record = checkpointRecord(journal, rel);
    await resolveWorkspacePath(recordWorkspace(ctx, record), record.path, { write: true });
    const current = (await readBytes(recordWorkspace(ctx, record), record.path))!;
    if (current.length > MAX_CHECKPOINT_BYTES) throw new Error('新起点预览仅支持不超过 128KiB 的文本文件；较大文件请保留当前内容并新建会话。');
    const currentHash = hash(current);
    if (currentHash === record.afterHash) throw new Error('文件没有需要确认的外部修改，请刷新修改面板。');
    return { path: displayPath(record), content: decode(current), currentHash, recordHash: recordHash(record), byteLength: current.length };
  });
}
function checkpointRecord(journal: Journal, relativePath: string): ChangeRecord {
  const record = journal.records.find(r => workspacePathKey(displayPath(r)) === workspacePathKey(relativePath));
  if (!record) throw new Error('没有找到此文件的修改记录。');
  if (record.pending) throw new Error('上次文件写入未完成，不能创建新起点；请先检查并恢复修改记录。');
  return record;
}
/** Explicit desktop-user approval only. Do not expose this as an agent tool. */
export async function checkpointChange(ctx: WorkspaceContext, sessionId: string, relativePath: string, expectedHash: string, expectedRecordHash: string): Promise<void> {
  const rel = path.isAbsolute(relativePath) ? path.resolve(relativePath) : normalizeRelative(relativePath); const file = journalPath(ctx.dataDir, sessionId);
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || !/^[a-f0-9]{64}$/.test(expectedRecordHash)) throw new Error('无效的预览校验值，请重新预览。');
  return locked(file, async () => {
    const journal = await loadJournal(ctx, sessionId);
    const record = checkpointRecord(journal, rel);
    if (recordHash(record) !== expectedRecordHash) throw new Error('修改记录在预览后已变化，未创建新起点；请取消后重新预览。');
    // Re-resolve containment and read under the same journal lock used by edit/undo.
    await resolveWorkspacePath(recordWorkspace(ctx, record), record.path, { write: true });
    const current = (await readBytes(recordWorkspace(ctx, record), record.path))!;
    decode(current);
    if (current.length > MAX_CHECKPOINT_BYTES) throw new Error('新起点预览仅支持不超过 128KiB 的文本文件；较大文件请保留当前内容并新建会话。');
    if (hash(current) !== expectedHash) throw new Error('文件在预览后已再次修改，未创建新起点；请取消后重新预览。');
    if (expectedHash === record.afterHash) throw new Error('文件没有需要确认的外部修改，请刷新修改面板。');
    const approved = current.toString('base64');
    // Evidence and the new undo segment are one atomic commit. Never discard the
    // old bytes first, and never rewrite immutable per-round tool evidence.
    journal.checkpoints = [...(journal.checkpoints ?? []), { id: randomUUID(), approvedAt: new Date().toISOString(), previous: structuredClone(record), approved, approvedHash: expectedHash }];
    record.before = approved;
    record.after = approved;
    record.afterHash = expectedHash;
    await atomicJson(file, journal, ctx.dataDir);
    // The workspace itself is untouched. If an external editor races the commit,
    // normal afterHash checks still reject the next edit/undo without losing data.
  });
}
