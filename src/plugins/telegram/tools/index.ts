import type Anthropic from "@anthropic-ai/sdk";
import * as R from "remeda";
import type { ToolCall } from "../../../services/llm.ts";
import { failure, type ToolContext, type Changes } from "./define.ts";
import { cronTools } from "./crons.ts";
import { memoryTools } from "./memory.ts";
import { metricsTools } from "./metrics.ts";
import { pluginTools } from "./plugins.ts";

const tools = [...memoryTools, ...metricsTools, ...pluginTools, ...cronTools];
export const definitions = tools.map((tool) => tool.definition);

export type ToolResults = { blocks: Anthropic.ToolResultBlockParam[]; changes: Changes };

async function executeTool(call: ToolCall, context: ToolContext) {
  const tool = tools.find((t) => t.definition.name === call.name);
  const output = tool ? await tool.run(call.input, context) : failure(`unknown tool: ${call.name}`);
  context.log.info`tool ${call.name}: ${output.is_error ? "failed" : "done"}`;
  const { saved, failed, ...result } = output;
  return {
    saved,
    failed,
    block: { type: "tool_result" as const, tool_use_id: call.id, ...result },
  };
}

export async function executeTools(calls: ToolCall[], context: ToolContext): Promise<ToolResults> {
  const results = await Array.fromAsync(calls, (call) => executeTool(call, context));
  return {
    blocks: results.map((r) => r.block),
    changes: {
      saved: R.sumBy(results, (r) => r.saved),
      failed: R.sumBy(results, (r) => r.failed),
    },
  };
}
