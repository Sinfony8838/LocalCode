import React, { useId } from 'react';
import type { AgentMode } from '../shared/contracts';
import { t } from './i18n';

export function agentModeLabel(mode?: AgentMode): string {
  return mode === 'auto' ? t('Auto（High）') : mode === 'ultra' ? 'Ultra' : 'Off';
}

export function AgentModePicker({ mode, local, disabled, onChange }: {
  mode: AgentMode; local: boolean; disabled: boolean; onChange(mode: AgentMode): void;
}) {
  const description = useId();
  const hint = mode === 'off' ? t('仅使用主 Agent')
    : local
      ? mode === 'auto' ? t('按需只读调查，本地模型串行处理请求') : t('优先只读复核，本地模型串行处理请求')
      : mode === 'auto' ? t('按需只读调查，可能增加模型请求和费用') : t('优先并行只读复核，可能增加模型请求和费用');
  return <div className="agent-mode-picker">
    <label>{t('Agent 调度')}
      <select value={mode} aria-describedby={description} disabled={disabled}
        onChange={event => onChange(event.target.value as AgentMode)}>
        {(['off', 'auto', 'ultra'] as const).map(value => <option key={value} value={value}>{agentModeLabel(value)}</option>)}
      </select>
    </label>
    <span id={description} aria-live="polite">{hint}</span>
  </div>;
}
