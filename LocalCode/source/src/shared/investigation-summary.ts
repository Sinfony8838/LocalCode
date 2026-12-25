// Only cumulative counts cross from the worker. Questions, findings, tool input,
// source paths and model output stay out of session summaries.
const fields = ['system', 'model', 'verified', 'limit', 'timeout', 'uncited', 'failed', 'cancelled'] as const;
export type InvestigationSummary = Record<typeof fields[number], number> & { requests?: number };

export function emptyInvestigations(local: boolean): InvestigationSummary {
  return {system:0, model:0, verified:0, limit:0, timeout:0, uncited:0, failed:0, cancelled:0,
    ...(local ? {} : {requests:0})};
}

export const started = (s: InvestigationSummary) => s.system + s.model;
export const returned = (s: InvestigationSummary) => s.limit + s.timeout + s.uncited + s.failed;
export const pending = (s: InvestigationSummary) => started(s) - returned(s) - s.verified - s.cancelled;

export function advanceInvestigation(s: InvestigationSummary, event: Record<string, unknown>) {
  switch (event.type) {
    case 'explore_request_start':
      if (s.requests === undefined || !pending(s)) return s;
      return {...s, requests:s.requests + 1};
    case 'delegation_start':
      if (event.source !== 'model' && event.source !== 'system') return s;
      return {...s, [event.source]:s[event.source] + 1};
    case 'delegation_end': {
      if (pending(s) <= 0) return s;
      const key = event.status === 'cancelled' ? 'cancelled'
        : event.status === 'completed' && event.reason === 'verified' ? 'verified'
        : event.reason === 'tool_budget' ? 'limit'
        : event.reason === 'timeout' ? 'timeout'
        : event.reason === 'invalid_citation' ? 'uncited' : 'failed';
      return {...s, [key]:s[key] + 1};
    }
    default: return s;
  }
}

// Ignore late or malformed snapshots. An absent local request count is unknown.
export function readInvestigation(value: InvestigationSummary, previous?: InvestigationSummary) {
  if (!value || typeof value !== 'object') return;
  if (previous && (value.requests === undefined) !== (previous.requests === undefined)) return;
  const clean = emptyInvestigations(value.requests === undefined);
  for (const k of [...fields, 'requests'] as const) {
    const n = value[k];
    if (k === 'requests' && n === undefined) continue;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < (previous?.[k] ?? 0) || n > 1_000_000) return;
    clean[k] = n;
  }
  if (pending(clean) < 0 || (clean.requests && !started(clean))) return;
  return clean;
}
