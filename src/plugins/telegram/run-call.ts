import { okAsync, type ResultAsync } from "neverthrow";
import {
  memoryToolSchemas,
  parseMemoryCall,
  runMemoryTool,
  type MemoryToolFns,
} from "../../domains/memory/tools.ts";
import {
  metricsToolSchemas,
  parseMetricsCall,
  runMetricsTool,
  type MetricsToolFns,
} from "../../domains/metrics/tools.ts";
import { failedOutcome, type Outcome, type ToolContext } from "../../domains/tools.ts";
import type { ToolCall } from "../../services/llm.ts";
import type { Logger } from "../../services/logger.ts";

export const makeRunCall = ({
  memory,
  metrics,
  log,
  ctx,
}: {
  memory: Omit<MemoryToolFns, "log">;
  metrics: Omit<MetricsToolFns, "log">;
  log: Logger;
  ctx: ToolContext;
}) => {
  const runMemory = runMemoryTool({ ...memory, log, ctx });
  const runMetrics = runMetricsTool({ ...metrics, log, ctx });

  return (call: ToolCall): ResultAsync<Outcome, never> => {
    if (Object.hasOwn(memoryToolSchemas, call.name)) return runMemory(parseMemoryCall(call));
    if (Object.hasOwn(metricsToolSchemas, call.name)) return runMetrics(parseMetricsCall(call));
    return okAsync(failedOutcome(call, `unknown tool: ${call.name}`, 1));
  };
};
