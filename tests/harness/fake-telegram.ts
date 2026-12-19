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

export const makeFakeTelegram = ({ failSends = 0 } = {}) => {
  let toFail = failSends;
  let attempts = 0;
  const sent: Sent[] = [];
  const problems: string[] = [];

  const makeBot: TelegramRuntime["makeBot"] = ({ config }) => {
    const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { botInfo });
    bot.api.config.use((_prev, method, payload) => {
      if (method !== "sendMessage") {
        problems.push(`unexpected Telegram API call: ${method}`);
      } else if (toFail-- > 0) {
        attempts += 1;
        return Promise.resolve({ ok: false, error_code: 500, description: "send failed" } as never);
      } else {
        attempts += 1;
        const { chat_id, text } = payload as { chat_id: string | number; text: string };
        sent.push({ chatId: String(chat_id), text });
      }
      return Promise.resolve({ ok: true, result: { message_id: sent.length, date: 0 } } as never);
    });
    return bot;
  };

  return {
    runtime: { makeBot, retry: withRetry({ attempts: 3, delayMs: 10 }) } satisfies TelegramRuntime,
    attempts: () => attempts,
    drain: () => ({ sent: sent.splice(0), problems: problems.splice(0) }),
  };
};

export type FakeTelegram = ReturnType<typeof makeFakeTelegram>;
