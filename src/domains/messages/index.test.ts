import { DateTime } from "luxon";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { AppConfig } from "../../services/config.ts";
import { useHarness } from "../../utils/harness.ts";
import { makeMessagesDomain, type MessagesDomain } from "./index.ts";

describe("Messages Domain", () => {
  const harness = useHarness();
  let messages: MessagesDomain;

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    messages = makeMessagesDomain({ db: harness.db, log: silentLogger, config: {} as AppConfig });
  });

  afterAll(async () => {
    await harness.teardown();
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

    const result = await messages.getChatHistory({ chatId: "123", limit: 2 });

    expect(result._unsafeUnwrap().map((m) => m.message)).toEqual(["answer", "follow-up"]);
  });

  const row = (message: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
    chatId: "123",
    senderId: "456",
    senderName: "Jo",
    message,
    isBot: 0,
    createdAt,
    ...extra,
  });

  describe("getMessagesSince", () => {
    it("converts since to UTC for the window boundary", async () => {
      await harness.db
        .insertInto("messages")
        .values([
          row("before", "2025-01-02 07:59:59"),
          row("at", "2025-01-02 08:00:00"),
          row("after", "2025-01-02 09:00:00"),
        ])
        .execute();
      const since = DateTime.fromISO("2025-01-02T00:00:00", { zone: "America/Los_Angeles" });

      const result = await messages.getMessagesSince({ chatId: "123", since });

      expect(result._unsafeUnwrap().map((m) => m.message)).toEqual(["at", "after"]);
    });

    it("keeps the newest rows up to limit, oldest first", async () => {
      await harness.db
        .insertInto("messages")
        .values([
          row("one", "2025-01-01 10:00:00"),
          row("two", "2025-01-01 11:00:00"),
          row("three", "2025-01-01 12:00:00"),
        ])
        .execute();
      const since = DateTime.fromISO("2025-01-01T00:00:00", { zone: "utc" });

      const result = await messages.getMessagesSince({ chatId: "123", since, limit: 2 });

      expect(result._unsafeUnwrap().map((m) => m.message)).toEqual(["two", "three"]);
    });

    it("excludes other chats", async () => {
      await harness.db
        .insertInto("messages")
        .values([
          row("mine", "2025-01-01 10:00:00"),
          row("theirs", "2025-01-01 10:00:00", { chatId: "999" }),
        ])
        .execute();
      const since = DateTime.fromISO("2025-01-01T00:00:00", { zone: "utc" });

      const result = await messages.getMessagesSince({ chatId: "123", since });

      expect(result._unsafeUnwrap().map((m) => m.message)).toEqual(["mine"]);
    });
  });

  describe("formatMessagesForPrompt", () => {
    const msg = (message: string, isBot: boolean, createdAt: string) =>
      ({ senderName: "Jo", message, isBot, createdAt }) as Parameters<
        MessagesDomain["formatMessagesForPrompt"]
      >[0][number];

    it("formats entries in the timezone with the bot as You", () => {
      expect(
        messages.formatMessagesForPrompt(
          [msg("hi", false, "2025-01-02 08:30:00"), msg("hello", true, "2025-01-02 08:31:00")],
          "America/Los_Angeles",
        ),
      ).toBe("[2025-01-02 00:30] Jo: hi\n[2025-01-02 00:31] You: hello");
    });

    it("says so when there are none", () => {
      expect(messages.formatMessagesForPrompt([], "utc")).toBe("No recent messages.");
    });
  });

  it("starts model history with a user turn and ends it with one", () => {
    const msg = (message: string, isBot: boolean) =>
      ({ senderName: "Jo", message, isBot }) as Parameters<MessagesDomain["mapToLLM"]>[0][number];

    expect(messages.mapToLLM([msg("welcome", true), msg("hi", false), msg("hello", true)])).toEqual(
      [
        { role: "user", content: "[Conversation continues]" },
        { role: "assistant", content: "welcome" },
        { role: "user", content: "Jo says: hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "[Please continue]" },
      ],
    );
  });
});
