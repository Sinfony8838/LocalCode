export {
  ToolExecutionError,
  appendWarningToError,
  classifyErrorMessage,
  classifyToolError,
  classifyToolOutcome,
  formatActionableToolError,
  isAbortError,
  type SafeToolTelemetry,
  type ToolErrorCode,
  type ToolOutcomeCode,
  type ToolResultDetails,
} from './error-taxonomy.js';
export {
  diagnoseToolArguments,
  formatArgumentValidationError,
  type ArgumentDiagnosis,
} from './argument-diagnostics.js';
export {
  ToolLoopGuard,
  computeFailureSignature,
  computeFailureSignatureCandidates,
  type LoopGuardOptions,
  type LoopGuardStats,
} from './loop-detector.js';
