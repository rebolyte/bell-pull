import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { AppConfig } from "../../services/config.ts";
import { useHarness } from "../../utils/harness.ts";
import type { LLMMessageParam } from "../../services/llm.ts";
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

  it("replays stored tool rounds before the bot reply", () => {
    const context: LLMMessageParam[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "n", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
    ];
    const msg = (message: string, isBot: boolean, llmContext: LLMMessageParam[] | null = null) =>
      ({ senderName: "Jo", message, isBot, llmContext }) as Parameters<
        MessagesDomain["mapToLLM"]
      >[0][number];

    expect(messages.mapToLLM([msg("hi", false), msg("done", true, context)])).toEqual([
      { role: "user", content: "Jo says: hi" },
      ...context,
      { role: "assistant", content: "done" },
      { role: "user", content: "[Please continue]" },
    ]);
  });

  it("stores llmContext as JSON and reads it back, null when absent or invalid", async () => {
    const llmContext: LLMMessageParam[] = [{ role: "user", content: [] }];
    const base = { chatId: "1", senderId: "b", senderName: "Bot", isBot: true };

    await messages.storeChatMessage({ ...base, message: "with", llmContext });
    await messages.storeChatMessage({ ...base, message: "without" });
    await harness.db
      .insertInto("messages")
      .values({ ...base, isBot: 1, message: "bad", llmContext: "{}" })
      .execute();

    const history = (await messages.getChatHistory({ chatId: "1" }))._unsafeUnwrap();
    expect(history.map((m) => m.llmContext)).toEqual([llmContext, null, null]);
  });
});
