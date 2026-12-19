import { Bot, type Context } from "grammy";
import type { TelegramRuntime } from "../../src/types/index.ts";
import { withRetry } from "../../src/utils/retry.ts";

const botInfo = { id: 1, is_bot: true, first_name: "Noelle", username: "noelle_bot" };

export const makeFakeTelegram = ({
  chatId,
  failSends = 0,
}: {
  chatId: string;
  failSends?: number;
}) => {
  const state = { sent: [] as string[], attempts: 0, toFail: failSends };

  const makeBot: TelegramRuntime["makeBot"] = ({ config }) => {
    const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { botInfo: botInfo as Context["me"] });
    bot.api.config.use((_prev, method, payload) => {
      const { chat_id, text } = payload as { chat_id: string | number; text: string };
      state.attempts += 1;
      if (method === "sendMessage" && state.toFail-- > 0)
        return Promise.resolve({ ok: false, error_code: 500, description: "send failed" } as never);
      const wrong = method !== "sendMessage" || String(chat_id) !== chatId;
      state.sent.push(wrong ? `${method} to ${chat_id}: ${text}` : text);
      return Promise.resolve({
        ok: true,
        result: { message_id: state.sent.length, date: 0 },
      } as never);
    });
    return bot;
  };

  return {
    state,
    runtime: { makeBot, retry: withRetry({ attempts: 3, delayMs: 10 }) } satisfies TelegramRuntime,
  };
};
