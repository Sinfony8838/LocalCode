import React, { useId } from 'react';
import type { AgentMode } from '../shared/contracts';
import { t } from './i18n';

export function agentModeLabel(mode?: AgentMode): string {
  return mode === 'auto' ? t('Auto（High）') : mode === 'ultra' ? 'Ultra' : 'Off';
}

export function AgentModePicker({ mode, disabled, onChange }: {
  mode: AgentMode; disabled: boolean; onChange(mode: AgentMode): void;
}) {
  const description = useId();
  const hint = mode === 'off' ? t('仅使用主 Agent')
    : mode === 'auto' ? t('按需调查，可能增加模型请求') : t('优先并行调查和复核，可能增加模型请求');
  return <div className="agent-mode-picker">
    <label>{t('Agent 调度')}
      <select value={mode} aria-describedby={description} disabled={disabled}
        onChange={event => onChange(event.target.value as AgentMode)}>
        {(['off', 'auto', 'ultra'] as const).map(value => <option key={value} value={value}>{agentModeLabel(value)}</option>)}
      </select>
    </label>
    <span id={description}>{hint}</span>
  </div>;
}
