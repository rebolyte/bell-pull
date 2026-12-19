import { Bot, type Context } from "grammy";
import type { TelegramRuntime } from "../../src/types/index.ts";
import { withRetry } from "../../src/utils/retry.ts";

const botInfo = {
  id: 1,
  is_bot: true,
  first_name: "Noelle",
  username: "noelle_bot",
} as Context["me"];

export type Sent = { chatId: string; text: string };

type ApiCall = { method: string; payload: Record<string, unknown> };

export const makeFakeTelegram = () => {
  const apiCalls: ApiCall[] = [];

  const makeBot: TelegramRuntime["makeBot"] = ({ config }) => {
    const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { botInfo });
    bot.api.config.use((_prev, method, payload) => {
      apiCalls.push({ method, payload: payload as Record<string, unknown> });
      const result = { message_id: apiCalls.length, date: 0, chat: { id: 0, type: "private" } };
      return Promise.resolve({ ok: true, result } as never);
    });
    return bot;
  };

  const runtime: TelegramRuntime = { makeBot, retry: withRetry({ attempts: 3, delayMs: 10 }) };

  return {
    runtime,
    drain: (): { sent: Sent[]; violations: string[] } => {
      const taken = apiCalls.splice(0);
      return {
        sent: taken
          .filter((c) => c.method === "sendMessage")
          .map((c) => ({ chatId: String(c.payload.chat_id), text: String(c.payload.text) })),
        violations: taken
          .filter((c) => c.method !== "sendMessage")
          .map((c) => `unexpected Telegram API call: ${c.method}`),
      };
    },
  };
};

export type FakeTelegram = ReturnType<typeof makeFakeTelegram>;
