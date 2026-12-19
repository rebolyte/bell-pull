import { err, ok, type Result } from "neverthrow";
import type { AppError } from "../../errors.ts";
import {
  NO_RESPONSE_MESSAGE,
  REFUSAL_MESSAGE,
  type LLMMessageParam,
  type LLMReply,
} from "../../services/llm.ts";
import type { Deps } from "../../types/index.ts";
import { makeFooter } from "./footer.ts";
import type { ToolContext, Writes } from "./tools/define.ts";
import { definitions, executeTools, type ToolResults } from "./tools/index.ts";

type ChatTurn = {
  systemPrompt: string;
  messages: LLMMessageParam[];
  toolContext: ToolContext;
  round: number;
  writes: Writes;
};

type Reply = { content: string; footer?: string };

const fallback = (writes: Writes, content = NO_RESPONSE_MESSAGE): Reply => ({
  content,
  footer: makeFooter(writes, true),
});

const completedReply = (text: string, writes: Writes, debug: boolean): Reply =>
  text.trim() ? { content: text, footer: makeFooter(writes, debug) } : fallback(writes);

const nextTurn = (
  turn: ChatTurn,
  content: LLMReply["content"],
  results: ToolResults,
): ChatTurn => ({
  ...turn,
  messages: [
    ...turn.messages,
    { role: "assistant", content },
    { role: "user", content: results.blocks },
  ],
  round: turn.round + 1,
  writes: {
    changed: turn.writes.changed + results.writes.changed,
    failed: turn.writes.failed + results.writes.failed,
  },
});

export async function answer(
  turn: ChatTurn,
  deps: Deps<"llm" | "log" | "config">,
): Promise<Result<Reply, AppError>> {
  const final = turn.round === 4;
  const response = await deps.llm.generate({
    messages: turn.messages,
    systemPrompt: turn.systemPrompt,
    tools: definitions,
    cache: true,
    toolChoice: final ? { type: "none" } : undefined,
  });
  if (response.isErr()) {
    if (turn.round === 0) return err(response.error);
    deps.log.error("LLM call failed after tools ran", { error: response.error });
    return ok(fallback(turn.writes));
  }

  const { stopReason, text, toolCalls, content } = response.value;
  if (stopReason === "refusal") return ok(fallback(turn.writes, REFUSAL_MESSAGE));
  if (stopReason === "max_tokens") return ok(fallback(turn.writes));
  if (!toolCalls.length)
    return ok(completedReply(text, turn.writes, deps.config.LOG_LEVEL === "debug"));
  if (final) return ok(fallback(turn.writes));

  const results = await executeTools(toolCalls, turn.toolContext);
  return answer(nextTurn(turn, content, results), deps);
}
