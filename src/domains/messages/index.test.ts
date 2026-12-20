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
