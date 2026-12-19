import { afterAll, beforeAll, beforeEach, describe, it } from "bun:test";
import { expect } from "bun:test";
import { useHarness } from "../../utils/harness.ts";
import { makeMessagesDomain, MessagesDomain } from "./index.ts";

describe("Messages Domain", () => {
  const harness = useHarness();
  let messagesDomain: MessagesDomain;
  const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} } as any;
  const config = { port: 3000, host: "0.0.0.0", env: "development" } as any;

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    messagesDomain = makeMessagesDomain({ db: harness.db, log, config });
  });

  afterAll(async () => {
    await harness.teardown();
  });

  describe("storeChatMessage", () => {
    it("should store and return a message with generated id", async () => {
      const input = {
        chatId: "chat_123",
        senderId: "user_456",
        senderName: "John Doe",
        message: "Hello world",
        isBot: false,
      };

      const result = await messagesDomain.storeChatMessage(input);
      const stored = result._unsafeUnwrap();

      expect(stored.chatId).toEqual(input.chatId);
      expect(stored.message).toEqual(input.message);
      expect(typeof stored.id).toBe("number");
    });
  });

  describe("getChatHistory", () => {
    it("should retrieve messages for a given chat", async () => {
      await messagesDomain.storeChatMessage({
        chatId: "chat_123",
        senderId: "user_456",
        senderName: "John Doe",
        message: "Hello world",
        isBot: false,
      });

      const result = await messagesDomain.getChatHistory({ chatId: "chat_123" });
      const history = result._unsafeUnwrap();

      expect(history.length).toBe(1);
      expect(history[0]).toMatchObject({
        chatId: "chat_123",
        message: "Hello world",
      });
    });

    it("keeps the newest rows in insertion order when timestamps tie", async () => {
      await harness.db
        .insertInto("messages")
        .values(
          ["question", "answer", "follow-up"].map((message) => ({
            chatId: "123",
            senderId: "456",
            senderName: "Jo",
            message,
            isBot: message === "answer" ? 1 : 0,
            createdAt: "2025-01-01 12:00:00",
          })),
        )
        .execute();

      const result = await messagesDomain.getChatHistory({ chatId: "123", limit: 2 });
      expect(result._unsafeUnwrap().map((m) => m.message)).toEqual(["answer", "follow-up"]);
    });

    it("should return empty array for unknown chat", async () => {
      const result = await messagesDomain.getChatHistory({ chatId: "nonexistent" });
      const history = result._unsafeUnwrap();

      expect(history.length).toBe(0);
    });
  });

  describe("mapToLLM", () => {
    const msg = (message: string, isBot: boolean) =>
      ({ senderName: "Jo", message, isBot }) as Parameters<MessagesDomain["mapToLLM"]>[0][number];

    it("prepends a user message when history starts with the bot", () => {
      expect(messagesDomain.mapToLLM([msg("welcome", true), msg("hi", false)])).toEqual([
        { role: "user", content: "[Conversation continues]" },
        { role: "assistant", content: "welcome" },
        { role: "user", content: "Jo says: hi" },
      ]);
    });

    it("leaves history that starts with the user", () => {
      expect(messagesDomain.mapToLLM([msg("hi", false), msg("hello", true)])).toEqual([
        { role: "user", content: "Jo says: hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "[Please continue]" },
      ]);
    });

    it("handles only a bot message", () => {
      expect(messagesDomain.mapToLLM([msg("welcome", true)])).toEqual([
        { role: "user", content: "[Conversation continues]" },
        { role: "assistant", content: "welcome" },
        { role: "user", content: "[Please continue]" },
      ]);
    });

    it("keeps empty history empty", () => {
      expect(messagesDomain.mapToLLM([])).toEqual([]);
    });
  });
});
