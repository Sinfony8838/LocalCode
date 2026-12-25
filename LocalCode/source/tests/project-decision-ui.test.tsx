import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import Composer, { emptyDraft } from '../src/renderer/Composer';
import type { ModelChoice } from '../src/renderer/ModelPicker';
import { setLocale } from '../src/renderer/i18n';
import type { AgentMode, ProviderConfig } from '../src/shared/contracts';
import { APP_LOCALES } from '../src/shared/i18n';

const noop = () => {};
function schedulingHint(kind: ProviderConfig['kind'], agentMode: AgentMode) {
  const selected: ModelChoice = {
    provider: { id: 'test', kind, name: 'Test', model: 'test', baseUrl: 'http://localhost',
      contextWindow: 8192, maxTokens: 512, hasKey: false },
    model: { id: 'test', contextWindow: 8192, maxTokens: 512, enabled: true },
  };
  const html = renderToStaticMarkup(<Composer draft={{ ...emptyDraft(), agentMode }} projectId="test"
    choices={[selected]} selected={selected} onChange={noop} onModel={noop} textareaRef={{ current: null }}
    busy={false} pending={false} importing={false} stopPending={false} settingsOpen={false}
    onSend={noop} onStop={noop} onPick={noop} onImport={noop} />);
  const match = html.match(/<select[^>]+aria-describedby="([^"]+)"[^>]*>.*?<\/select><\/label><span id="\1" aria-live="polite">([^<]+)<\/span>/);
  expect(match).not.toBeNull();
  return match![2];
}

afterEach(() => setLocale('zh-CN'));

describe('model-aware investigation choices', () => {
  it.each(APP_LOCALES)('explains serial local checks and extra cloud requests in %s', locale => {
    setLocale(locale);
    const [serial, costs] = {
      'zh-CN': ['串行', '费用'], en: ['one at a time', 'costs'],
      ja: ['順に処理', '費用'], ko: ['한 번에 하나씩', '비용'],
    }[locale];
    for (const mode of ['auto', 'ultra'] as const) {
      const local = schedulingHint('ollama', mode);
      expect(local).toContain(serial);
      expect(local).not.toContain(costs);
      for (const provider of ['openai', 'anthropic', 'responses'] as const) {
        const cloud = schedulingHint(provider, mode);
        expect(cloud).toContain(costs);
        expect(cloud).not.toContain(serial);
      }
    }
    const off = schedulingHint('ollama', 'off');
    expect(schedulingHint('openai', 'off')).toBe(off);
    expect(off).not.toContain(costs);
    expect(off).not.toContain(serial);
  });
});
