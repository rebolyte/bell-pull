import { type CommandContext, Context, webhookCallback as telegramWebhookCallback } from "grammy";
import type { Plugin } from "../../types/index.ts";
import { handleMessage, type BotDeps } from "./chat.ts";
import { configSchema, type TelegramConfig } from "./schema.ts";
import { extractContext, handleBotError, onlyChat, sendAndStoreMessage } from "./lib.ts";
import { withRetry } from "../../utils/retry.ts";
import { sendDailyBriefing } from "./briefing.ts";

export { handleMessage, type BotDeps };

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

  if (result.isErr()) await handleBotError(result.error, msgCtx, messagesDomain, log, retry);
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

  if (result.isErr()) await handleBotError(result.error, msgCtx, messagesDomain, log, retry);
};

export const telegramPlugin: Plugin<TelegramConfig, BotDeps> = {
  name: "telegram",
  configSchema,
  init: (apps, container) => {
    const bot = container.telegram.makeBot({ config: container.config });
    const deps: BotDeps = { ...container, retry: container.telegram.retry };

    bot.use(onlyChat({ chatId: container.config.TELEGRAM_CHAT_ID, log: container.log }));
    bot.command("start", (ctx) => handleStartCommand(ctx, deps));
    bot.command("help", (ctx) => handleHelpCommand(ctx, deps));
    bot.on("message", (ctx) => handleMessage(ctx, deps));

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
        const bot = container.telegram.makeBot({ config: container.config });
        return sendDailyBriefing(bot, container).map((chunks) => ({
          sent: chunks.length,
        }));
      },
    },
  ],
};
