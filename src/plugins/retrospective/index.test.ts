import { describe, it } from "bun:test";
import { expect } from "bun:test";
import { DateTime } from "luxon";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import { sendWeeklyRetrospective } from "./index.ts";

const makeMockBot = (mockApi: { sendMessage: unknown }) => ({ api: mockApi }) as any;

describe("Weekly Retrospective", () => {
  it("generates retro from metrics and memories, sends via telegram", async () => {
    const h = await createTestHarness({
      anthropic: { responses: ["*Week in Review*\nA solid week overall."] },
      config: { TELEGRAM_CHAT_ID: "test-chat-123" },
    });

    try {
      const today = DateTime.fromISO("2024-06-15", { zone: "utc" });

      await h.container.db
        .insertInto("memories")
        .values([{ text: "Watched: The Holdovers", date: "2024-06-12" }])
        .execute();

      await h.container.metrics.record([
        {
          date: "2024-06-10",
          metric: "steps",
          value: 8000,
          unit: "count",
          source: "apple-health",
        },
        {
          date: "2024-06-11",
          metric: "steps",
          value: 9000,
          unit: "count",
          source: "apple-health",
        },
      ]);

      const result = await sendWeeklyRetrospective(
        makeMockBot(h.mockApi),
        h.container,
        "test-chat-123",
        today,
      );

      expect(result.isOk()).toBe(true);
      expect(h.mockAnthropic.requests).toHaveLength(1);

      const prompt = h.mockAnthropic.requests[0].messages[0].content;
      expect(prompt).toContain("steps:");
      expect(h.mockAnthropic.requests[0].output_config).toEqual({ effort: "medium" });
      expect(prompt).toContain("Watched: The Holdovers");

      expect(h.mockApi.sent).toEqual([
        { chatId: "test-chat-123", text: "*Week in Review*\nA solid week overall." },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it("handles empty metrics gracefully", async () => {
    const h = await createTestHarness({
      anthropic: { responses: ["Quiet week."] },
    });

    try {
      const today = DateTime.fromISO("2024-06-15", { zone: "utc" });

      const result = await sendWeeklyRetrospective(
        makeMockBot(h.mockApi),
        h.container,
        "test-chat",
        today,
      );

      expect(result.isOk()).toBe(true);

      const prompt = h.mockAnthropic.requests[0].messages[0].content;
      expect(prompt).toContain("No metrics data");
    } finally {
      await h.cleanup();
    }
  });

  it("includes chat from the week under review only", async () => {
    const h = await createTestHarness({ anthropic: { responses: ["Retro."] } });

    try {
      const today = DateTime.fromISO("2024-06-15", { zone: "utc" });
      const sender = { chatId: "123", senderId: "1", senderName: "Jo", isBot: 0 };
      await h.container.db
        .insertInto("messages")
        .values([
          { ...sender, message: "Prior week", createdAt: "2024-06-08 23:59:59" },
          { ...sender, message: "Finished the marathon", createdAt: "2024-06-09 00:00:00" },
        ])
        .execute();

      await sendWeeklyRetrospective(makeMockBot(h.mockApi), h.container, "123", today);

      const prompt = h.mockAnthropic.requests[0].messages[0].content;
      expect(prompt).toContain("Finished the marathon");
      expect(prompt).not.toContain("Prior week");
    } finally {
      await h.cleanup();
    }
  });

  it("stores the full LLM request on the first chunk only", async () => {
    const h = await createTestHarness({
      anthropic: { responses: [`${"a".repeat(3000)}\n${"b".repeat(3000)}`] },
      config: { RATE_LIMIT_DELAY_MS: 0 },
    });

    try {
      const result = await sendWeeklyRetrospective(makeMockBot(h.mockApi), h.container, "123");
      expect(result._unsafeUnwrap()).toHaveLength(2);

      const rows = await h.container.db
        .selectFrom("messages")
        .select("llmRequest")
        .orderBy("id")
        .execute();
      const sent = h.mockAnthropic.requests[0];

      expect(sent.system).toBeTruthy();
      expect(JSON.parse(rows[0].llmRequest!)).toEqual({
        messages: sent.messages,
        systemPrompt: sent.system,
        effort: "medium",
      });
      expect(rows[1].llmRequest).toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  it("returns error when no chat ID configured", async () => {
    const h = await createTestHarness({
      anthropic: { responses: ["test"] },
      config: { TELEGRAM_CHAT_ID: "" },
    });

    try {
      const result = await sendWeeklyRetrospective(makeMockBot(h.mockApi), h.container);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain("No chat ID");
    } finally {
      await h.cleanup();
    }
  });

  it("stores bot response in message history", async () => {
    const h = await createTestHarness({
      anthropic: { responses: ["Weekly summary here."] },
    });

    try {
      const today = DateTime.fromISO("2024-06-15", { zone: "utc" });
      await sendWeeklyRetrospective(makeMockBot(h.mockApi), h.container, "test-chat-123", today);

      const history = (
        await h.container.messages.getChatHistory({ chatId: "test-chat-123" })
      )._unsafeUnwrap();
      expect(history[0]).toMatchObject({ isBot: true, message: "Weekly summary here." });
    } finally {
      await h.cleanup();
    }
  });
});
