import type Anthropic from "@anthropic-ai/sdk";
import * as R from "remeda";
import type { ToolCall } from "../../../services/llm.ts";
import { failure, type ToolContext, type Writes } from "./define.ts";
import { memoryTools } from "./memory.ts";
import { metricsTools } from "./metrics.ts";

const tools = [...memoryTools, ...metricsTools];
export const definitions = tools.map((tool) => tool.definition);

export type ToolResults = { blocks: Anthropic.ToolResultBlockParam[]; writes: Writes };

async function executeTool(call: ToolCall, context: ToolContext) {
  const tool = tools.find((t) => t.definition.name === call.name);
  const output = tool ? await tool.run(call.input, context) : failure(`unknown tool: ${call.name}`);
  context.log.info`tool ${call.name}: ${output.is_error ? "failed" : "done"}`;
  const { changed, failed, ...result } = output;
  return {
    changed,
    failed,
    block: { type: "tool_result" as const, tool_use_id: call.id, ...result },
  };
}

export async function executeTools(calls: ToolCall[], context: ToolContext): Promise<ToolResults> {
  const results = await Array.fromAsync(calls, (call) => executeTool(call, context));
  return {
    blocks: results.map((r) => r.block),
    writes: {
      changed: R.sumBy(results, (r) => r.changed),
      failed: R.sumBy(results, (r) => r.failed),
    },
  };
}
