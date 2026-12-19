import type Anthropic from "@anthropic-ai/sdk";
import {
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
  type StreamRequest,
} from "../fixtures/mocks.ts";

type Call = { tool: string; input: unknown };

export const call = (tool: string, input: unknown): Call => ({ tool, input });

export const turn = (...parts: (Call | string)[]) =>
  makeMessageResponse(
    [
      makeThinkingBlock("planning", "sig"),
      ...parts.map((p, i) =>
        typeof p === "string" ? makeTextBlock(p) : makeToolUseBlock(p.tool, p.input, `toolu_${i}`),
      ),
    ],
    { stop_reason: "tool_use" },
  );

export const stop = (reason: Anthropic.StopReason, text = "") =>
  makeMessageResponse(text, { stop_reason: reason });

export const toolResults = (request: StreamRequest) =>
  (request.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[]).map((b) => ({
    id: b.tool_use_id,
    text: typeof b.content === "string" ? b.content : JSON.stringify(b.content),
    error: !!b.is_error,
  }));
