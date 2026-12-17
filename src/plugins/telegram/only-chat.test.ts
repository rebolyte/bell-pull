import { describe, expect, it, mock } from "bun:test";
import { Bot, type Context } from "grammy";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import { onlyChat } from "./lib.ts";

const botInfo = {
  id: 1,
  is_bot: true,
  first_name: "Noelle",
  username: "noelle_bot",
} as Context["me"];

const send = async (chatId: number, text: string) => {
  const onStart = mock(() => {});
  const onMessage = mock(() => {});
  const bot = new Bot("1:test", { botInfo });
  bot.use(onlyChat({ chatId: "123", log: silentLogger }));
  bot.command("start", onStart);
  bot.on("message", onMessage);
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: chatId, type: "private", first_name: "A" },
      from: { id: chatId, is_bot: false, first_name: "A" },
      text,
      entities: text.startsWith("/")
        ? [{ type: "bot_command", offset: 0, length: text.length }]
        : undefined,
    },
  });
  return { onStart, onMessage };
};

describe("onlyChat", () => {
  it("lets the configured chat through", async () => {
    expect((await send(123, "hi")).onMessage).toHaveBeenCalledTimes(1);
    expect((await send(123, "/start")).onStart).toHaveBeenCalledTimes(1);
  });

  it("ignores other chats, commands included", async () => {
    expect((await send(999, "hi")).onMessage).not.toHaveBeenCalled();
    expect((await send(999, "/start")).onStart).not.toHaveBeenCalled();
  });
});
