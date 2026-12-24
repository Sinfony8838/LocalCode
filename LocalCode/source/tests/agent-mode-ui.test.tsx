import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import Composer, { emptyDraft } from '../src/renderer/Composer';
import { RecoveryCard, RunTiming } from '../src/renderer/RunSummary';
import { setLocale } from '../src/renderer/i18n';
import type { SessionView } from '../src/shared/contracts';

const session: SessionView = { id: 's', projectId: 'project', title: 'task', createdAt: '', updatedAt: '',
  providerId: 'local', status: 'idle', messages: [], tools: [] };
const noop = () => {};
function compose(current?: SessionView, busy = false) {
  return renderToStaticMarkup(<Composer draft={emptyDraft(current)} projectId={current ? current.projectId ?? undefined : 'new'}
    onChange={noop} textareaRef={{ current: null }} choices={[]} onModel={noop} busy={busy} pending={false}
    importing={false} stopPending={false} settingsOpen={false} onSend={noop} onStop={noop} onPick={noop} onImport={noop} />);
}

afterEach(() => setLocale('zh-CN'));

describe('per-session scheduling controls', () => {
  it('shows the default choice, a request warning and no separate High mode', () => {
    const html = compose();
    expect(html).toContain('Agent 调度');
    expect(html).toContain('value="auto" selected="">Auto（High）');
    expect(html).not.toContain('value="high"');
    expect(html).toContain('可能增加模型请求');
    expect(compose({ ...session, projectId: null })).not.toContain('Agent 调度');
    expect(compose(session)).toContain('value="off" selected="">Off');
    expect(compose(session)).not.toContain('可能增加模型请求');
  });

  it('renders a locked, localized selector during an Ultra run', () => {
    setLocale('en');
    const html = compose({ ...session, agentMode: 'ultra' }, true);
    expect(html).toMatch(/Agent scheduling<select[^>]*disabled/);
    expect(html).toContain('value="ultra" selected="">Ultra');
    expect(html).toContain('May send extra model requests');
  });

  it('uses the recorded run mode in the recovery card and shows actual child calls', () => {
    const interrupted: SessionView = { ...session, agentMode: 'auto', status: 'interrupted', runId: 'r',
      runs: [{ runId: 'r', startedAt: '', status: 'interrupted', recoverable: true, recoveryVersion: 1, changes: [], changeScope: 'file_tools' }] };
    const card = () => renderToStaticMarkup(<RecoveryCard session={interrupted} pending={false} onContinue={noop} onReview={noop} />);
    expect(card()).toContain('续做沿用调度档位 Off');
    const run = interrupted.runs![0];
    run.agentMode = 'ultra'; run.childToolCalls = 4;
    expect(card()).toContain('续做沿用调度档位 Ultra');
    expect(renderToStaticMarkup(<RunTiming run={run} />)).toContain('子 Agent 工具调用 4 次');
  });
});
