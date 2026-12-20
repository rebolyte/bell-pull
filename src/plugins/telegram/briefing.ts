import { DateTime } from "luxon";
import { errAsync, ResultAsync } from "neverthrow";
import type { Bot } from "grammy";
import { sendAndStoreMessage } from "./lib.ts";
import { makeBriefingPrompt, type TelegramPrompts } from "./prompt.ts";
import { configSchema, resolvePrompts } from "./schema.ts";
import { AppError, appError } from "../../errors.ts";
import type { Deps } from "../../types/index.ts";
import type { Message } from "../../domains/messages/schema.ts";
import type { CategorizedMemories } from "../../domains/memory/schema.ts";

type BriefingDeps = Deps<"config" | "llm" | "memory" | "messages" | "plugins" | "telegram">;

const weekDayCheatsheet = (today: DateTime): string =>
  Array.from({ length: 7 }, (_, i) => {
    const day = today.plus({ days: i });
    const prefix = i === 0 ? "Today: " : i === 1 ? "Tomorrow: " : "";
    return `* ${prefix}${day.toFormat("EEEE, MMMM d")}`;
  }).join("\n");

const generateBriefingContent = (
  { llm, memory, messages: messagesDomain, config }: BriefingDeps,
  prompts: TelegramPrompts,
  memories: CategorizedMemories,
  messages: Message[],
  today: DateTime,
) => {
  const weekdaysHelp = weekDayCheatsheet(today);
  const memoriesString = memory.formatCategorizedMemoriesForPrompt(memories);
  const todayStr = today.toFormat("EEEE, MMMM d");
  const messagesString = messagesDomain.formatMessagesForPrompt(messages, config.TIMEZONE);
  const briefingPrompt = makeBriefingPrompt(
    prompts,
    memoriesString,
    weekdaysHelp,
    todayStr,
    messagesString,
  );

  return llm.generateText({
    messages: [{ role: "user", content: briefingPrompt }],
    systemPrompt: prompts.backstory,
    effort: "medium",
  });
};

export const sendDailyBriefing = (
  bot: Bot,
  deps: BriefingDeps,
  chatId?: string,
  today?: DateTime,
): ResultAsync<string[], AppError> => {
  const finalChatId = chatId || deps.config.TELEGRAM_CHAT_ID;
  const finalToday = today || DateTime.now().setZone(deps.config.TIMEZONE).startOf("day");

  if (!finalChatId) {
    return errAsync(appError("validation", "No chat ID provided or configured"));
  }

  return deps.plugins
    .getConfig("telegram", configSchema)
    .andThen((telegramPluginConfig) => {
      const prompts = resolvePrompts(telegramPluginConfig);
      return ResultAsync.combine([
        deps.memory.getRelevantMemories(finalToday),
        deps.messages.getMessagesSince({
          chatId: finalChatId,
          since: finalToday.minus({ days: 1 }).startOf("day"),
        }),
      ]).andThen(([memories, messages]) =>
        generateBriefingContent(deps, prompts, memories, messages, finalToday),
      );
    })
    .andThen((content) =>
      sendAndStoreMessage({
        msgCtx: { api: bot.api, chatId: finalChatId },
        content,
        messagesDomain: deps.messages,
        config: deps.config,
        retry: deps.telegram.retry,
      }),
    );
};
