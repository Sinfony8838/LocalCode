// Shared with the Node 24 evaluation driver. Keep this module dependency-free.
const codes = new Set([
  'ok', 'invalid_arguments', 'path_type', 'not_found', 'invalid_regex', 'no_results',
  'permission_denied', 'repeated_call', 'budget_exhausted', 'tool_error', 'model_error',
  'transport', 'delegation_denied', 'delegation_fallback', 'compaction_failed', 'cancelled',
]);
const reasons = new Set(['native', 'disabled', 'empty_question', 'tool_budget', 'duplicate', 'new_evidence',
  'new_question', 'unchecked', 'verified', 'invalid_citation', 'cancelled', 'timeout', 'child_error']);
const tools = new Set(('list_files read_file read_outline search edit_file write_file explore_codebase unknown ' +
  'load_skill powershell web_fetch start_background_command poll_process_output stop_process ask_question propose_plan get_goal update_goal').split(' '));
const types = new Set(('run_start tool_start tool_end tool_rejected delegation_request delegation_decision delegation_start delegation_end ' +
  'run_settled request_retry explore_request_retry request_start explore_request_start request_error explore_request_error ' +
  'compaction_start compaction_end model_usage tool_limit first_response explore_first_response first_text first_thinking ' +
  'capabilities invalid_limit delegation_proposal usage_missing').split(' '));
const counters = new Set(('elapsedMs attempt delayMs remainingTools evidenceCount citationCount verifiedCount parentToolCalls ' +
  'childToolCalls toolCalls invalidCalls contextWindow maxTokens summaryRequests summaryCompactionRequests firstTextMs ' +
  'firstThinkingMs toolLimit matchCount scannedFiles repeatCount').split(' '));
const actors = new Set(['parent', 'child']);
const policies = new Set(['solo', 'native', 'gated']);
const enums = new Map([
  ['type', types], ['code', codes], ['status', new Set(['completed', 'interrupted', 'failed', 'fallback', 'cancelled'])],
  ['stage', new Set(['run','tool','model','delegation','context'])], ['policy', policies], ['delegationPolicy', policies],
  ['reason', reasons], ['toolName', tools], ['actor', actors],
  ['source', new Set(['model', 'system'])], ['agentMode', new Set(['off', 'auto', 'ultra'])],
  ['stopReason', new Set(['stop','length','toolUse','error','aborted'])],
]);
const integer = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

// Project at the first persistence boundary. In particular no provider IDs,
// free text, paths, model names, tool arguments or raw usage extensions.
export function projectEvent(data: Record<string, unknown>) {
  if (typeof data.type !== 'string' || !types.has(data.type)) return;
  const row: Record<string, unknown> = { schema: 2 };
  const type = data.type;
  row.stage = type.startsWith('delegation_') ? 'delegation' : type.startsWith('compaction_') ? 'context'
    : /^(tool_|invalid_limit)/.test(type) ? 'tool' : /request|model_usage|first_/.test(type) ? 'model' : 'run';
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' && (enums.get(k)?.has(v) ||
        (['parentToolId','toolId','delegationId'].includes(k) && /^(?:p\d{1,6}|d\d{1,6}(?:\.t\d{1,6})?)$/.test(v)))) row[k] = v;
    if (typeof v === 'boolean' && ['isError','allowed','evaluation','canDelegate','empty','truncated'].includes(k)) row[k] = v;
    if (integer(v) && (counters.has(k) || (k === 'status' && v >= 100 && v <= 599))) row[k] = v;
  }
  if (type === 'model_usage') {
    const usage = data.usage as Record<string, unknown> | undefined;
    row.usage = Object.fromEntries(['input','output','cacheRead','cacheWrite'].filter(k => integer(usage?.[k])).map(k => [k,usage![k]]));
    if (row.stopReason === 'error') row.code = 'model_error';
  }
  if (type === 'delegation_decision' && row.allowed === false) row.code = 'delegation_denied';
  if (type === 'delegation_end' && row.status === 'fallback') row.code = 'delegation_fallback';
  if (type === 'compaction_end' && row.isError) row.code = 'compaction_failed';
  return row;
}
