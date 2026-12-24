import type { AgentMode } from '../shared/contracts.js';
import { MAX_EXPLORE_STEPS, type Exploration } from './delegation.js';

type Mode = Exclude<AgentMode, 'off'>;
type Topic = { text: string; terms: string[] };
type Source = 'system' | 'model';
type Launch = (input: Exploration, source: Source, signal: AbortSignal, spend: () => boolean) => Promise<string>;
const action = /修复|修改|校验|验证|查找|调查|排查|定位|分析|检查|处理|保留|替换|过滤|去掉|删除|移除|支持|同步|隐藏|重构|实现|增加|更新|优化|\b(fix|change|verify|check|find|trace|investigate|review|handle|replace|filter|remove|support|hide|refactor|implement|add|update|optimize)\b/iu;
const dependency = /^(?:然后|之后|再根据|接着|在此基础|根据上述|随后|then\b|after\b|using (?:that|the result)\b)/iu;
const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
const ignored = /^(?:the|and|with|from|true|false|null|when|for|this|that|code|file|must|into|are|not|only|also|both|then|keep|all|each|any|src|lib|test|tests|index|tsx|jsx|package|json)$/i;
const constraint = /^(?:(?:只|仅)(?:能|允许|可)?(?:修改|编辑|更改)|(?:禁止|不要|不得|不允许)|请直接(?:修复|修改)|(?:only (?:edit|change|modify)|do not)\b)/iu;
export const forbidsDelegation = (prompt: string) => /(?:不(?:要|允许|得)|禁止|无需)(?:使用|启动|调用)?(?:子代理|子\s*agent|委派|多\s*agent)|do not delegate|no subagents?/iu.test(prompt);
function termsOf(text: string) {
  return [...new Set((text.match(/[a-zA-Z_][a-zA-Z_0-9]{2,}/g) ?? [])
    .filter(t => !ignored.test(t) && !action.test(t)).map(t => t.toLowerCase()))].slice(0, 10);
}
function same(a: Topic, b: Topic) {
  const x = normalized(a.text), y = normalized(b.text);
  const shared = a.terms.filter(t => b.terms.includes(t)).length;
  return !!x && !!y && (x.includes(y) || y.includes(x) ||
    (shared > 0 && shared >= Math.min(a.terms.length, b.terms.length)));
}

// Only the task and the parent's observable tool choices enter planning.
// No hidden reasoning, reference patches, filenames from the grader or extra planning request.
export function topicsFor(prompt: string, mode: Mode): Topic[] {
  if (prompt.length > 6000 || /[\x60]{3}|https?:\/\//.test(prompt) || forbidsDelegation(prompt)) return [];
  const parts = prompt.split(/[。！？；;\n]+|\.\s+|(?:同时|以及|并且|并行|另外|此外|并(?=修复|检查|验证|更新|调查|处理))|\band (?:also )?(?=fix|check|verify|review|update|trace|investigate|remove|add)/iu)
    .map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const topics: Topic[] = [];
  for (const text of parts) {
    if (dependency.test(text)) break;
    if (text.length < 5 || text.length > 320 || constraint.test(text) || !action.test(text)) continue;
    const topic = { text, terms: termsOf(text) };
    if (!topics.some(t => same(t, topic))) topics.push(topic);
  }
  if (topics.length < 2) return [];
  // A short heading followed by several concrete requirements is context.
  if (topics.length > 2 && topics[0].text === parts[0] && parts[0].length < 32 &&
    /(?:增加|实现|支持|添加|\badd\b|\bimplement\b)/iu.test(parts[0])) topics.shift();
  if (mode === 'auto' && topics.every(t => !t.terms.length) && prompt.length < 36) return [];
  // Promote explicit compatibility / regression checks in deeper reviews.
  if (mode === 'ultra') {
    const review = /兼容|回归|反例|边界|副作用|影响范围|compatib|regression|edge case|side effect/i;
    topics.sort((a, b) => Number(review.test(b.text)) - Number(review.test(a.text)));
  }
  return topics.slice(0, 8);
}

export class Investigations {
  private readonly topics: Topic[];
  private readonly seen = new Set<string>();
  private readonly requested: Array<Topic & { scope?: string }> = [];
  private considered = false;
  private hasSource = false;
  private readonly mode: Mode;
  constructor(prompt: string, mode: Mode, private readonly remaining: () => number,
    private readonly serial: boolean, private readonly launch: Launch,
    private readonly deadlineMs = 45_000) {
    this.mode = mode;
    this.topics = topicsFor(prompt, mode);
  }

  observe(line: string) {
    if (!line.trim() || /^\s*(?:\/\/|\/\*|\*|#|import\b|export\s+\{)/.test(line)) return;
    this.hasSource = true;
    const tokens = new Set(line.toLowerCase().match(/[a-z_][a-z_0-9]{2,}/g));
    for (const t of this.topics) for (const term of t.terms) if (tokens.has(term)) this.seen.add(term);
  }

  private resolved(topic: Topic, scope?: string) {
    return (!scope && topic.terms.length > 0 && topic.terms.every(t => this.seen.has(t))) ||
      this.requested.some(t => (t.scope ?? '') === (scope ?? '') && same(t, topic));
  }

  // Explicit tool requests retain their normalized, authorized scope.
  async explicit(input: Exploration, signal: AbortSignal) {
    signal.throwIfAborted();
    const topic = { text: input.question, terms: termsOf(input.question) };
    if (this.resolved(topic, input.scopePath)) return '已调查相同问题或已有对应线索，请直接核对已有证据。';
    if (this.remaining() < MAX_EXPLORE_STEPS + 2) return '剩余额度不足，请主任务自行核实。';
    this.requested.push({ ...topic, scope: input.scopePath });
    let left = MAX_EXPLORE_STEPS;
    return this.launch(input, 'model', signal, () => left-- > 0 && this.remaining() > 2);
  }

  // Re-evaluate gaps after a successful project read. One autonomous batch
  // per turn. The parent may still request distinct investigations later.
  async afterRead(signal: AbortSignal, proposed: string[] = []): Promise<string[]> {
    signal.throwIfAborted();
    if (this.considered || !this.hasSource || !this.topics.length || this.remaining() < MAX_EXPLORE_STEPS + 2) return [];
    const pending = proposed.map(text => ({ text, terms: termsOf(text) }));
    const gaps = this.topics.filter(t => !this.resolved(t) && !pending.some(p => same(t, p)));
    this.considered = true;
    const width = this.mode === 'auto' && gaps.some(t => !t.terms.length) ? 1 : 2;
    const planned = gaps.slice(0, Math.max(0, width - proposed.length));
    if (!planned.length) return [];
    const batch = AbortSignal.any([signal, AbortSignal.timeout(this.deadlineMs)]);
    let left = MAX_EXPLORE_STEPS;
    const spend = () => !batch.aborted && left-- > 0 && this.remaining() > 2;
    const run = async (topic: Topic) => {
      if (batch.aborted || left <= 0 || this.resolved(topic)) return '';
      this.requested.push(topic);
      const instruction = this.mode === 'ultra'
        ? '独立核查调用链、反例和关联行为，区分证据与推断。'
        : '定位相关实现，给出可核对的证据。';
      return this.launch({ question: instruction + topic.text }, 'system', batch, spend);
    };
    const results: string[] = [];
    if (this.serial) {
      for (const gap of planned) results.push(await run(gap).catch(() => ''));
    } else {
      const settled = await Promise.allSettled(planned.map(run));
      for (const r of settled) if (r.status === 'fulfilled') results.push(r.value);
    }
    signal.throwIfAborted();
    if (batch.aborted) results.push('调查已超时，未核实的部分请主任务重查。');
    return results.filter(Boolean);
  }
}
