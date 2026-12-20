import type Anthropic from "@anthropic-ai/sdk";
import type { LLMMessageParam } from "../../../services/llm.ts";

export const MAX_TOOL_RESULT_CHARS = 4000;
const TRUNCATED_SUFFIX = "\n[truncated]";

const truncate = (text: string) =>
  text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}${TRUNCATED_SUFFIX}`
    : text;

const resultText = (content: Anthropic.ToolResultBlockParam["content"]): string | undefined =>
  typeof content === "string" || content === undefined
    ? content
    : content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

const toStoredBlock = (block: Anthropic.ContentBlockParam): Anthropic.ContentBlockParam[] => {
  switch (block.type) {
    case "text":
      return block.text.trim() ? [{ type: "text", text: block.text }] : [];
    case "tool_use":
      return [{ type: "tool_use", id: block.id, name: block.name, input: block.input }];
    case "tool_result": {
      const text = resultText(block.content);
      return [
        {
          type: "tool_result",
          tool_use_id: block.tool_use_id,
          ...(text === undefined ? {} : { content: truncate(text) }),
          ...(block.is_error ? { is_error: true } : {}),
        },
      ];
    }
    default:
      return [];
  }
};

export const toStoredContext = (rounds: LLMMessageParam[]): LLMMessageParam[] =>
  rounds.map((msg) =>
    typeof msg.content === "string"
      ? msg
      : ({ role: msg.role, content: msg.content.flatMap(toStoredBlock) } as LLMMessageParam),
  );
