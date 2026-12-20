import type Anthropic from "@anthropic-ai/sdk";
import type { LLMMessageParam } from "../../../services/llm.ts";

export const MAX_TOOL_RESULT_CHARS = 4000;

const truncate = (text: string) =>
  text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n[truncated]`
    : text;

const toStoredBlock = (block: Anthropic.ContentBlockParam): Anthropic.ContentBlockParam[] => {
  if (block.type === "thinking" || block.type === "redacted_thinking") return [];
  if (block.type === "tool_result" && typeof block.content === "string")
    return [{ ...block, content: truncate(block.content) }];
  return [block];
};

export const toStoredContext = (rounds: LLMMessageParam[]): LLMMessageParam[] =>
  rounds.map((msg) =>
    msg.role === "system" || typeof msg.content === "string"
      ? msg
      : { ...msg, content: msg.content.flatMap(toStoredBlock) },
  );
