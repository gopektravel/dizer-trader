/**
 * Public surface of the S1 strategy decision core.
 *
 * Everything exported here is standalone: no React, no Tauri, no broker, no
 * market-data manager, no legacy engine. Consumers wire it to the rest of the
 * application themselves.
 */

export type {
  DataValidity,
  DecisionFilter,
  DecisionOutcome,
  DecisionRecord,
  EvaluationResult,
  EvaluationTelemetry,
  RegisterResult,
  StrategyContext,
  StrategyDefinition,
  StrategyFn,
  StrategyInput,
  StrategySignal,
} from './types';

export { DEFAULT_DECISION_LOG_LIMIT, MIN_DECISION_LOG_LIMIT, DecisionLog } from './DecisionLog';
export { StrategyEngine } from './StrategyEngine';