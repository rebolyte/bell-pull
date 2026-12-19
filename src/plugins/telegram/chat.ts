import type { Context, Filter } from "grammy";
import { DateTime } from "luxon";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import type { Message } from "../../domains/messages/schema.ts";
import type { RetryFn } from "../../utils/retry.ts";
import { extractContext, handleBotError, sendAndStoreMessage, type MessageContext } from "./lib.ts";
import { makeSystemPrompt } from "./prompt.ts";
import { configSchema, resolveConfig } from "./schema.ts";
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

export type BotDeps = Deps<
  "config" | "log" | "llm" | "memory" | "metrics" | "messages" | "plugins"
> & {
  retry?: RetryFn;
};

type ChatTurn = {
  systemPrompt: string;
  messages: LLMMessageParam[];
  toolContext: ToolContext;
  round: number;
  writes: Writes;
};

type Reply = { content: string; footer?: string };

export async function handleMessage(ctx: Filter<Context, "message">, deps: BotDeps): Promise<void> {
  const message = extractContext(ctx);
  deps.log.info`received: ${message.messageText.slice(0, 100)}...`;
  if (message.messageText.startsWith("/")) return;

  const result = await respond(message, deps);
  if (result.isErr())
    await handleBotError(result.error, message, deps.messages, deps.log, deps.retry);
}

async function respond(
  message: MessageContext,
  deps: BotDeps,
): Promise<Result<string[], AppError>> {
  const stored = await deps.messages.storeChatMessage({
    chatId: message.chatId,
    senderId: message.senderId,
    senderName: message.senderName,
    message: message.messageText,
    isBot: false,
  });
  if (stored.isErr()) return err(stored.error);

  const turn = await startTurn(stored.value, deps);
  if (turn.isErr()) return err(turn.error);

  const reply = await answer(turn.value, deps);
  if (reply.isErr()) return err(reply.error);

  return sendAndStoreMessage({
    msgCtx: message,
    ...reply.value,
    messagesDomain: deps.messages,
    config: deps.config,
    retry: deps.retry,
  });
}

async function startTurn(
  { chatId }: Message,
  { config, plugins, memory, metrics, messages, log }: BotDeps,
): Promise<Result<ChatTurn, AppError>> {
  const telegram = await plugins.getConfig("telegram", configSchema);
  if (telegram.isErr()) return err(telegram.error);

  const settings = resolveConfig(telegram.value);
  const today = DateTime.now().setZone(config.TIMEZONE);
  const date = today.toFormat("yyyy-MM-dd");
  const context = await ResultAsync.combine([
    memory.getPromptMemories({
      inlineThreshold: settings.memoryInlineThreshold,
      daysBack: settings.memoryDaysBack,
      daysAhead: settings.memoryDaysAhead,
      recentUndated: settings.memoryRecentUndated,
      today,
    }),
    // Retrieve chat history for this chat, which now includes the current message we just stored.
    // by default, we'll get the last 50 messages
    messages.getChatHistory({ chatId }),
    metrics.topMetrics({ source: "telegram" }),
  ]);
  if (context.isErr()) return err(context.error);

  const [{ memories, omitted }, history, topMetrics] = context.value;
  return ok({
    systemPrompt: makeSystemPrompt(settings, {
      memories: memory.formatMemoriesForPrompt(memories),
      listed: memories.length,
      omitted,
      date,
      topMetrics: metrics.formatTopMetricsForPrompt(topMetrics),
    }),
    messages: messages.mapToLLM(history),
    toolContext: { memory, metrics, log, today: date, pluginConfig: telegram.value ?? undefined },
    round: 0,
    writes: { changed: 0, failed: 0 },
  });
}

async function answer(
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
