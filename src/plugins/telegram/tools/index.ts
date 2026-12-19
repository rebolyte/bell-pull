import type Anthropic from "@anthropic-ai/sdk";
import type { ToolCall } from "../../../services/llm.ts";
import { failure, type ToolContext } from "./define.ts";
import { memoryTools } from "./memory.ts";
import { metricsTools } from "./metrics.ts";

const tools = [...memoryTools, ...metricsTools];
export const definitions = tools.map((tool) => tool.definition);

export type Outcome =
  | { kind: "done"; call: ToolCall; summary: string; changed: number; failed: number }
  | { kind: "failed"; call: ToolCall; error: string; failed: number };

export async function executeTool(call: ToolCall, context: ToolContext): Promise<Outcome> {
  const tool = tools.find((t) => t.definition.name === call.name);
  const output = tool
    ? await tool.run(call.input, context)
    : failure(`unknown tool: ${call.name}`, 1);
  context.log.info`tool ${call.name}: ${output.is_error ? "failed" : "done"}`;
  return output.is_error
    ? { kind: "failed", call, error: output.content, failed: output.failed }
    : {
        kind: "done",
        call,
        summary: output.content,
        changed: output.changed,
        failed: output.failed,
      };
}

export const toToolResult = (outcome: Outcome): Anthropic.ToolResultBlockParam => ({
  type: "tool_result",
  tool_use_id: outcome.call.id,
  ...(outcome.kind === "failed"
    ? { content: outcome.error, is_error: true }
    : { content: outcome.summary }),
});
