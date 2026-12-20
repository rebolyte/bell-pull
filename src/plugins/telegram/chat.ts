import type { Context, Filter } from "grammy";
import { DateTime } from "luxon";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import type { Message } from "../../domains/messages/schema.ts";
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
import type { ToolContext, Changes } from "./tools/define.ts";
import { toStoredContext } from "./tools/context.ts";
import { definitions, executeTools } from "./tools/index.ts";

export type BotDeps = Deps<
  | "config"
  | "log"
  | "llm"
  | "memory"
  | "metrics"
  | "messages"
  | "plugins"
  | "telegram"
  | "cronLog"
  | "catalog"
>;

type ChatTurn = {
  systemPrompt: string;
  history: LLMMessageParam[];
  rounds: LLMMessageParam[];
  toolContext: ToolContext;
  round: number;
  changes: Changes;
};

type Reply = { content: string; footer?: string; llmContext?: LLMMessageParam[] };

type State =
  | { step: "askClaude"; turn: ChatTurn }
  | { step: "runTools"; turn: ChatTurn; response: LLMReply }
  | { step: "done"; reply: Reply };

const MAX_TOOL_ROUNDS = 4;

export async function handleMessage(ctx: Filter<Context, "message">, deps: BotDeps): Promise<void> {
  const message = extractContext(ctx);
  deps.log.info`received: ${message.messageText.slice(0, 100)}...`;
  if (message.messageText.startsWith("/")) return;

  const result = await respond(message, deps);
  if (result.isErr())
    await handleBotError(result.error, message, deps.messages, deps.log, deps.telegram.retry);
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
    retry: deps.telegram.retry,
  });
}

async function startTurn(
  { chatId }: Message,
  { config, plugins, memory, metrics, messages, log, cronLog, catalog }: BotDeps,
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
    history: messages.mapToLLM(history),
    rounds: [],
    toolContext: {
      memory,
      metrics,
      log,
      plugins,
      cronLog,
      catalog,
      today: date,
      timezone: config.TIMEZONE,
      pluginConfig: telegram.value ?? undefined,
    },
    round: 0,
    changes: { saved: 0, failed: 0 },
  });
}

async function answer(
  turn: ChatTurn,
  deps: Deps<"llm" | "log" | "config">,
): Promise<Result<Reply, AppError>> {
  let state: State = { step: "askClaude", turn };

  while (state.step !== "done") {
    const next: Result<State, AppError> =
      state.step === "askClaude"
        ? await askClaude(state.turn, deps)
        : ok(await runTools(state.turn, state.response));
    if (next.isErr()) return err(next.error);
    state = next.value;
  }

  return ok(state.reply);
}

async function askClaude(
  turn: ChatTurn,
  { llm, log, config }: Deps<"llm" | "log" | "config">,
): Promise<Result<State, AppError>> {
  const response = await llm.generate({
    messages: [...turn.history, ...turn.rounds],
    systemPrompt: turn.systemPrompt,
    tools: definitions,
    cache: true,
    clearToolUses: true,
    toolChoice: turn.round === MAX_TOOL_ROUNDS ? { type: "none" } : undefined,
  });
  if (response.isOk()) return ok(afterResponse(turn, response.value, config.LOG_LEVEL === "debug"));
  if (turn.round === 0) return err(response.error);

  log.error("LLM call failed after tools ran", { error: response.error });
  return ok({ step: "done", reply: fallback(turn) });
}

function afterResponse(turn: ChatTurn, response: LLMReply, debug: boolean): State {
  const done = (reply: Reply): State => ({ step: "done", reply });

  if (response.stopReason === "refusal") return done(fallback(turn, REFUSAL_MESSAGE));
  if (response.stopReason === "max_tokens") return done(fallback(turn));
  if (!response.toolCalls.length) return done(completedReply(response.text, turn, debug));
  if (turn.round === MAX_TOOL_ROUNDS) return done(fallback(turn));
  return { step: "runTools", turn, response };
}

async function runTools(turn: ChatTurn, response: LLMReply): Promise<State> {
  const { blocks, changes } = await executeTools(response.toolCalls, turn.toolContext);
  return {
    step: "askClaude",
    turn: {
      ...turn,
      rounds: [
        ...turn.rounds,
        { role: "assistant", content: response.content },
        { role: "user", content: blocks },
      ],
      round: turn.round + 1,
      changes: {
        saved: turn.changes.saved + changes.saved,
        failed: turn.changes.failed + changes.failed,
      },
    },
  };
}

const withContext = ({ rounds }: ChatTurn) =>
  rounds.length ? { llmContext: toStoredContext(rounds) } : {};

const fallback = (turn: ChatTurn, content = NO_RESPONSE_MESSAGE): Reply => ({
  content,
  footer: makeFooter(turn.changes, true),
  ...withContext(turn),
});

const completedReply = (text: string, turn: ChatTurn, debug: boolean): Reply =>
  text.trim()
    ? { content: text, footer: makeFooter(turn.changes, debug), ...withContext(turn) }
    : fallback(turn);
