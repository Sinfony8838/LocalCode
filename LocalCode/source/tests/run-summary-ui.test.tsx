import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import RunSummary, { RecoveryCard } from '../src/renderer/RunSummary';
import { setLocale } from '../src/renderer/i18n';
import type { SessionView } from '../src/shared/contracts';
import type { RunSummary as Summary } from '../src/shared/contracts';

const summary: Summary = { runId: 'run', startedAt: '2026-01-01T00:00:00Z', status: 'completed',
  changes: [], changeScope: 'file_tools', durationMs: 1500 };

describe('runtime summary does not certify task verification', () => {
  it('shows a localized verification action only after unexpected interruption', () => {
    const session: SessionView = { id:'s', projectId:'p', title:'task', createdAt:'', updatedAt:'', runId:'run', providerId:'cloud',
      status:'interrupted', messages:[], tools:[{ id:'a',runId:'run',name:'edit_file',args:{path:'source.ts'},status:'failed',createdAt:'' }],
      runs:[{...summary, status:'interrupted', recoveryVersion:1}] };
    const html = () => renderToStaticMarkup(<RecoveryCard session={session} pending={false} onReview={()=>{}} onContinue={()=>{}}/>);
    expect(html()).toBe('');
    session.runs![0].recoverable = true;
    try {
      for (const [locale,label] of [['zh-CN','核验并继续'], ['en','Verify and resume'], ['ja','確認して再開'], ['ko','확인 후 재개']] as const) {
        setLocale(locale); expect(html()).toContain(label); expect(html()).toContain('source.ts');
      }
    } finally { setLocale('zh-CN'); }
    delete session.runs![0].recoveryVersion;
    expect(html()).toContain('缺少单次写入记录'); expect(html()).not.toContain('核验并继续');
  });
  it('shows elapsed time without claiming that a task or test passed', () => {
    const html = renderToStaticMarkup(<RunSummary run={summary} />);
    expect(html).toContain('用时 1秒');
    expect(html).toContain('aria-label="本轮运行记录"');
    expect(html).not.toContain('不代表测试或任务验收通过');
    expect(html).not.toContain('本轮已完成');
    expect(html).not.toContain('本轮完成总结');
    expect(html).not.toContain('lucide-check');
  });

  it.each([['failed', '本轮运行失败'], ['interrupted', '本轮已停止']] as const)('keeps %s visible', (status, label) => {
    const html = renderToStaticMarkup(<RunSummary run={{ ...summary, status }} />);
    expect(html).toContain(label);
    expect(html).not.toContain('本轮运行结束');
  });

  it('labels sub-second runs as under one second', () => {
    const html = renderToStaticMarkup(<RunSummary run={{ ...summary, durationMs: 400 }} />);
    expect(html).toContain('不足 1 秒');
    expect(html).not.toContain('0秒');
  });

  it('does not show an end record while the runtime is active', () => {
    expect(renderToStaticMarkup(<RunSummary run={{ ...summary, status: 'running' }} />)).toBe('');
  });
});
