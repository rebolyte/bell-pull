import * as z from "zod";
import { DateTime } from "luxon";
import { errAsync, ResultAsync } from "neverthrow";
import type { Bot } from "grammy";
import type { Deps, Plugin } from "../../types/index.ts";
import { type AppError, appError } from "../../errors.ts";
import { cron, textarea } from "../../services/config-schema.ts";
import { sendAndStoreMessage } from "../telegram/lib.ts";
import { configSchema as telegramConfigSchema, resolvePrompts } from "../telegram/schema.ts";
import { DEFAULT_RETRO_PROMPT, makeRetroPrompt } from "./prompt.ts";

const NAME = "retrospective";

const configSchema = z.object({
  "retrospective-weekly-schedule": cron(z.string().default("0 18 * * 0")),
  retroPrompt: textarea(
    z.string().default(DEFAULT_RETRO_PROMPT),
    "Variables: {{trends}}, {{memories}}, {{weekRange}}, {{today}}, {{messages}}",
  ),
});

type RetroConfig = z.infer<typeof configSchema>;

type RetroDeps = Deps<
  "config" | "log" | "llm" | "memory" | "metrics" | "messages" | "plugins" | "telegram"
>;

export const sendWeeklyRetrospective = (
  bot: Bot,
  container: RetroDeps,
  chatId?: string,
  today?: DateTime,
): ResultAsync<string[], AppError> => {
  const { config, log, llm, memory, metrics, messages, plugins } = container;
  const finalChatId = chatId || config.TELEGRAM_CHAT_ID;
  const finalToday = today || DateTime.now().setZone(config.TIMEZONE).startOf("day");

  if (!finalChatId) {
    return errAsync(appError("validation", "No chat ID configured"));
  }

  const from = finalToday.minus({ days: 6 }).toFormat("yyyy-MM-dd");
  const to = finalToday.toFormat("yyyy-MM-dd");
  const priorFrom = finalToday.minus({ days: 13 }).toFormat("yyyy-MM-dd");
  const priorTo = finalToday.minus({ days: 7 }).toFormat("yyyy-MM-dd");
  const weekRange = `${from} to ${to}`;

  return ResultAsync.combine([
    metrics.trends({ from, to, priorFrom, priorTo }),
    memory.getRelevantMemories(finalToday),
    plugins.getConfig(NAME, configSchema),
    plugins.getConfig("telegram", telegramConfigSchema),
    messages.getMessagesSince({
      chatId: finalChatId,
      since: finalToday.minus({ days: 6 }).startOf("day"),
    }),
  ])
    .andThen(([trendData, categorized, retroPluginConfig, telegramConfig, recentMessages]) => {
      const retroPromptTemplate = (retroPluginConfig?.config ?? configSchema.parse({})).retroPrompt;
      const { backstory } = resolvePrompts(telegramConfig);
      const trendsString = metrics.formatTrendsForPrompt(trendData);
      const weekMemories = [...categorized.today, ...categorized.lastWeek];
      const memoriesLines =
        weekMemories.length > 0
          ? weekMemories.map((m) => `- ${m.text}`).join("\n")
          : "No notable memories this week.";
      const retroPrompt = makeRetroPrompt(
        retroPromptTemplate,
        trendsString,
        memoriesLines,
        weekRange,
        to,
        messages.formatMessagesForPrompt(recentMessages, config.TIMEZONE),
      );

      return llm.generateText({
        messages: [{ role: "user", content: retroPrompt }],
        systemPrompt: backstory,
        effort: "medium",
      });
    })
    .andThen((content) => {
      log.info`[${NAME}] Generated weekly retrospective`;

      return memory
        .createMemories([{ date: to, text: `Weekly review: ${content.slice(0, 200)}...` }])
        .andThen(() =>
          sendAndStoreMessage({
            msgCtx: { api: bot.api, chatId: finalChatId },
            content,
            messagesDomain: messages,
            config,
            retry: container.telegram.retry,
          }),
        );
    });
};

export const retrospectivePlugin: Plugin<RetroConfig, RetroDeps> = {
  name: NAME,
  displayName: "Weekly Retrospective",
  configSchema,
  cronJobs: (config) => [
    {
      name: "retrospective-weekly",
      schedule: config?.["retrospective-weekly-schedule"] ?? "0 18 * * 0",
      fields: ["retroPrompt"],
      run: (container, _job) => {
        const bot = container.telegram.makeBot({ config: container.config });
        return sendWeeklyRetrospective(bot, container).map((chunks) => ({
          sent: chunks.length,
        }));
      },
    },
  ],
};
