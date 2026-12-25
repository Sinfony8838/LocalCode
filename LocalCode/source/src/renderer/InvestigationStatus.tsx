import React from 'react';
import { ChevronDown, GitFork } from 'lucide-react';
import type { RunSummary } from '../shared/contracts';
import { pending, readInvestigation, returned, started } from '../shared/investigation-summary';
import { t, useLocale } from './i18n';

export function InvestigationStatus({run, live = false}: {run?: RunSummary; live?: boolean}) {
  useLocale();
  if (!run || !['auto', 'ultra'].includes(run.agentMode ?? '')) return null;
  const stats = run.investigations && readInvestigation(run.investigations);
  // 0.2.16 records tool counts only. They cannot establish whether a child started.
  if (!stats) return !live && run.childToolCalls !== undefined
    ? <span>{t('子 Agent 工具调用 {count} 次', {count:run.childToolCalls})}</span> : null;
  const active = pending(stats);
  if (live) return run.status === 'running' && active > 0
    ? <div className="investigating" role="status"><GitFork size={14} />{t('正在进行 {count} 项只读调查', {count:active})}</div>
    : null;
  if (!started(stats)) return <span>{t('本轮未启动子 Agent')}</span>;
  const fallback = returned(stats);
  return <details className="investigations">
    <summary>
      <GitFork size={14} aria-hidden="true" />
      <span>{t('只读调查 {count} 项', {count:started(stats)})}</span>
      {stats.verified > 0 && <span className="verified">{t('引用核验通过 {count} 项', {count:stats.verified})}</span>}
      {fallback > 0 && <span className="returned">{t('交回主任务 {count} 项', {count:fallback})}</span>}
      {stats.cancelled > 0 && <span>{t('取消 {count} 项', {count:stats.cancelled})}</span>}
      {active > 0 && <span>{t('结果未知 {count} 项', {count:active})}</span>}
      <ChevronDown size={14} className="indicator" aria-hidden="true" />
    </summary>
    <div className="investigation-info">
      <p>{t('系统发起 {system} 项，模型发起 {model} 项', stats)}</p>
      <p>{t('子 Agent 工具调用 {count} 次', {count:run.childToolCalls ?? 0})}
        {stats.requests !== undefined && <> · {t('子模型请求尝试 {count} 次（含重试）', {count:stats.requests})}</>}</p>
      {stats.limit > 0 && <p>{t('{count} 项达到子工具上限，已交回主任务核对。', {count:stats.limit})}</p>}
      {stats.timeout > 0 && <p>{t('{count} 项调查超时，未采用超时结果。', {count:stats.timeout})}</p>}
      {stats.uncited > 0 && <p>{t('{count} 项缺少可核实的引用，已舍弃结论。', {count:stats.uncited})}</p>}
      {stats.failed > 0 && <p>{t('{count} 项调查出错，未采用其结论。', {count:stats.failed})}</p>}
      {stats.verified > 0 && <p>{t('已核对引用行与文件内容。仍需验证代码行为。')}</p>}
    </div>
  </details>;
}
