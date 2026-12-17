import {
  type CommandContext,
  Context,
  Filter,
  webhookCallback as telegramWebhookCallback,
} from "grammy";
import { DateTime } from "luxon";
import { ResultAsync } from "neverthrow";
import * as R from "remeda";
import type { Deps, Plugin } from "../../types/index.ts";

import { memoryTools } from "../../domains/memory/tools.ts";
import { metricsTools } from "../../domains/metrics/tools.ts";
import { NO_RESPONSE_MESSAGE, REFUSAL_MESSAGE } from "../../services/llm.ts";
import { makeIntakePrompt, makeSystemPrompt } from "./prompt.ts";
import { configSchema, resolveConfig, type TelegramConfig } from "./schema.ts";
import { extractContext, handleBotError, makeBot, onlyChat, sendAndStoreMessage } from "./lib.ts";
import { makeFooter } from "./footer.ts";
import { makeRunCall } from "./run-call.ts";
import { runToolLoop } from "./tool-loop.ts";
import { type RetryFn, withRetry } from "../../utils/retry.ts";
import { sendDailyBriefing } from "./briefing.ts";

export type BotDeps = Deps<
  "config" | "log" | "llm" | "memory" | "metrics" | "messages" | "plugins"
> & {
  retry?: RetryFn;
};

export const handleStartCommand = async (
  ctx: CommandContext<Context>,
  { config, log, messages: messagesDomain, retry = withRetry() }: BotDeps,
) => {
  const msgCtx = extractContext(ctx);
  const welcomeMessage =
    "Good day. I am Noelle, at your service. I shall make note of any important matters you wish me to remember and will ensure they are properly attended to at the appropriate time. If I may, I would like to ask you a few questions to understand how I can better serve you and your household.";

  const result = await sendAndStoreMessage({
    msgCtx,
    content: welcomeMessage,
    messagesDomain,
    config,
    retry,
  });

  result.match(
    () => {},
    (error) => handleBotError(error, msgCtx, messagesDomain, log, retry),
  );
};

export const handleHelpCommand = async (
  ctx: CommandContext<Context>,
  { config, log, messages: messagesDomain, retry = withRetry() }: BotDeps,
) => {
  const msgCtx = extractContext(ctx);
  const helpMessage =
    "I am your personal assistant who remembers important information for you. Simply tell me things you would like me to remember, and I will keep them organized for future reference.\n\nAvailable commands:\n/start - Introduction and initial setup\n/help - Show this help message";

  const result = await sendAndStoreMessage({
    msgCtx,
    content: helpMessage,
    messagesDomain,
    config,
    retry,
  });

  result.match(
    () => {},
    (error) => handleBotError(error, msgCtx, messagesDomain, log, retry),
  );
};

export const handleMessage = async (
  ctx: Filter<Context, "message">,
  {
    config,
    log,
    llm,
    memory,
    metrics,
    messages: messagesDomain,
    plugins,
    retry = withRetry(),
  }: BotDeps,
) => {
  const msgCtx = extractContext(ctx);

  log.info`received: ${msgCtx.messageText.slice(0, 100)}...`;

  if (msgCtx.messageText.startsWith("/")) {
    return;
  }

  const result = await messagesDomain
    .storeChatMessage({
      chatId: msgCtx.chatId,
      senderId: msgCtx.senderId,
      senderName: msgCtx.senderName,
      message: msgCtx.messageText,
      isBot: false,
    })
    .andThen(() => plugins.getConfig("telegram", configSchema))
    .andThen((telegramConfig) => {
      const settings = resolveConfig(telegramConfig);
      const today = DateTime.now().setZone(config.TIMEZONE);
      const todayStr = today.toFormat("yyyy-MM-dd");

      return ResultAsync.combine([
        memory.getPromptMemories({
          inlineThreshold: settings.memoryInlineThreshold,
          daysBack: settings.memoryDaysBack,
          daysAhead: settings.memoryDaysAhead,
          recentUndated: settings.memoryRecentUndated,
          today,
        }),
        // Retrieve chat history for this chat, which now includes the current message we just stored.
        // by default, we'll get the last 50 messages
        messagesDomain.getChatHistory({ chatId: msgCtx.chatId }),
        metrics.topMetrics({ source: "telegram" }),
      ]).andThen(([{ memories, omitted }, history, topMetricsSummary]) => {
        const formattedMemories = [
          memory.formatMemoriesForPrompt(memories),
          omitted > 0
            ? `Stored but not listed here: ${omitted}. Use search_memories to find them.`
            : null,
        ]
          .filter(R.isNonNullish)
          .join("\n\n");
        const metricsSection = metrics.formatTopMetricsForPrompt(topMetricsSummary);
        const basePrompt = makeSystemPrompt(settings, formattedMemories, todayStr, metricsSection);
        const systemPrompt =
          memories.length + omitted < 25
            ? `${basePrompt}\n\n${makeIntakePrompt(settings)}`
            : basePrompt;

        const run = runToolLoop({
          generate: llm.generate,
          log,
          runCall: makeRunCall({
            memory,
            metrics,
            log,
            ctx: { today: todayStr, pluginConfig: telegramConfig ?? undefined },
          }),
        });

        return run({
          systemPrompt,
          messages: messagesDomain.mapToLLM(history),
          tools: [...memoryTools, ...metricsTools],
        });
      });
    })
    .andThen(({ text, rounds, ended, replied }) =>
      sendAndStoreMessage({
        msgCtx,
        content: text ?? (ended === "refusal" ? REFUSAL_MESSAGE : NO_RESPONSE_MESSAGE),
        footer: makeFooter({ rounds, replied, debug: config.LOG_LEVEL === "debug" }) ?? undefined,
        messagesDomain,
        config,
        retry,
      }),
    );

  result.match(
    () => {},
    (error) => handleBotError(error, msgCtx, messagesDomain, log, retry),
  );
};

export const telegramPlugin: Plugin<TelegramConfig, BotDeps> = {
  name: "telegram",
  configSchema,
  init: (apps, container) => {
    const bot = makeBot({ config: container.config });

    bot.use(onlyChat({ chatId: container.config.TELEGRAM_CHAT_ID, log: container.log }));
    bot.command("start", (ctx) => handleStartCommand(ctx, container));
    bot.command("help", (ctx) => handleHelpCommand(ctx, container));
    bot.on("message", (ctx) => handleMessage(ctx, container));

    // https://grammy.dev/guide/deployment-types
    apps.public.use(
      "/webhook/telegram",
      telegramWebhookCallback(bot, "hono", { onTimeout: "return" }),
    );
  },
  cronJobs: (config) => [
    {
      name: "telegram-send-daily-briefing",
      fields: ["briefingPrompt"],
      schedule: config?.["telegram-send-daily-briefing-schedule"] ?? "0 9 * * *",
      run: (container, _job) => {
        const bot = makeBot({ config: container.config });
        return sendDailyBriefing(bot, container).map((chunks) => ({
          sent: chunks.length,
        }));
      },
    },
  ],
};
