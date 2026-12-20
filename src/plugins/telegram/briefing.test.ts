import { describe, it } from "bun:test";
import { expect } from "bun:test";
import { DateTime } from "luxon";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import { startApp } from "../../../tests/harness/index.ts";
import { sendDailyBriefing } from "./briefing.ts";

const makeMockBot = (mockApi: { sendMessage: unknown }) => ({ api: mockApi }) as any;

describe("Daily Briefing", () => {
  describe("sendDailyBriefing", () => {
    it("generates briefing from memories and sends via telegram", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: ["Good morning! Here's your briefing for today."],
        },
        config: { TELEGRAM_CHAT_ID: "test-chat-123" },
      });

      try {
        const today = DateTime.now().setZone("America/Los_Angeles").toFormat("yyyy-MM-dd");
        await h.container.db
          .insertInto("memories")
          .values([
            { text: "Doctor appointment at 10am", date: today },
            { text: "User prefers concise briefs", date: null },
          ])
          .execute();

        const result = await sendDailyBriefing(
          makeMockBot(h.mockApi),
          h.container,
          "test-chat-123",
          DateTime.fromISO(today, { zone: "America/Los_Angeles" }),
        );

        expect(result.isOk()).toBe(true);
        expect(h.mockAnthropic.requests).toHaveLength(1);

        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toContain("Doctor appointment");
        expect(prompt).toContain("concise briefs");
        expect(h.mockAnthropic.requests[0].output_config).toEqual({ effort: "medium" });

        expect(h.mockApi.sent).toEqual([
          { chatId: "test-chat-123", text: "Good morning! Here's your briefing for today." },
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("includes past week memories in prompt", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Briefing."] },
      });

      try {
        const today = DateTime.fromISO("2024-06-15", { zone: "America/Los_Angeles" });
        await h.container.db
          .insertInto("memories")
          .values([{ text: "Watched: The Brutalist", date: "2024-06-12" }])
          .execute();

        await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123", today);

        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toContain("Recent (past week)");
        expect(prompt).toContain("Watched: The Brutalist");
      } finally {
        await h.cleanup();
      }
    });

    it("includes weekday cheatsheet in prompt", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Your briefing."] },
      });

      try {
        const fixedDate = DateTime.fromISO("2024-01-15", { zone: "America/Los_Angeles" }); // Monday
        await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123", fixedDate);

        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toMatch(/Today:.*Monday/);
        expect(prompt).toMatch(/Tomorrow:.*Tuesday/);
      } finally {
        await h.cleanup();
      }
    });

    it("gives the prompt messages since the start of yesterday", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["Briefing."] } });

      try {
        const today = DateTime.fromISO("2024-06-15", { zone: "America/Los_Angeles" });
        await h.container.db
          .insertInto("messages")
          .values([
            {
              chatId: "123",
              senderId: "1",
              senderName: "Jo",
              isBot: 0,
              message: "OLDCHAT",
              createdAt: "2024-06-14 06:59:59",
            },
            {
              chatId: "123",
              senderId: "1",
              senderName: "Jo",
              isBot: 0,
              message: "NEWCHAT {{memories}}",
              createdAt: "2024-06-14 07:00:00",
            },
            {
              chatId: "123",
              senderId: "bot",
              senderName: "Noelle",
              isBot: 1,
              message: "BOTCHAT",
              createdAt: "2024-06-14 07:05:00",
            },
          ])
          .execute();

        await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123", today);

        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toContain("[2024-06-14 00:00] Jo: NEWCHAT {{memories}}");
        expect(prompt).toContain("[2024-06-14 00:05] You: BOTCHAT");
        expect(prompt).not.toContain("OLDCHAT");
      } finally {
        await h.cleanup();
      }
    });

    it("works when the saved template has no messages variable", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["Briefing."] } });

      try {
        await h.container.plugins.setConfig("telegram", { briefingPrompt: "Brief for {{today}}" });

        const result = await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123");

        expect(result.isOk()).toBe(true);
        expect(h.mockAnthropic.requests[0].messages[0].content).toContain("Brief for");
      } finally {
        await h.cleanup();
      }
    });

    it("fails the job when messages cannot be read", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["Briefing."] } });

      try {
        await h.container.db.schema.dropTable("messages").execute();

        const result = await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123");

        expect(result.isErr()).toBe(true);
        expect(h.mockAnthropic.requests).toHaveLength(0);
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
        const result = await sendDailyBriefing(makeMockBot(h.mockApi), h.container);

        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr()).toMatchObject({
          type: "validation",
          message: expect.stringContaining("No chat ID"),
        });
      } finally {
        await h.cleanup();
      }
    });

    it("handles empty memories gracefully", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["No events today."] },
      });

      try {
        const result = await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123");

        expect(result.isOk()).toBe(true);
        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toContain("No stored memories");
      } finally {
        await h.cleanup();
      }
    });

    it("separates dated and undated memories in prompt", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Briefing."] },
      });

      try {
        const today = DateTime.now().setZone("America/Los_Angeles");
        const todayStr = today.toFormat("yyyy-MM-dd");
        await h.container.db
          .insertInto("memories")
          .values([
            { text: "Dated event", date: todayStr },
            { text: "Background info", date: null },
          ])
          .execute();

        await sendDailyBriefing(makeMockBot(h.mockApi), h.container, "123", today);

        const prompt = h.mockAnthropic.requests[0].messages[0].content;
        expect(prompt).toContain("Today:");
        expect(prompt).toContain("General background:");
      } finally {
        await h.cleanup();
      }
    });
  });
});

describe("Daily briefing job", () => {
  const job = "telegram-send-daily-briefing";

  it("retries delivery, sends to the configured chat and stores the reply", async () => {
    await using app = await startApp({
      failSends: 1,
      memories: [{ text: "Likes tea" }],
      claude: ["Good morning, sir."],
    });

    expect(await app.dashboard.runJob("telegram", job)).toBeNull();

    expect(app.requests[0].messages[0].content).toContain("Likes tea");
    expect(app.telegram.attempts).toBe(2);
    expect(app.telegram.sent).toEqual(["Good morning, sir."]);
    expect(await app.chat()).toEqual(["bot: Good morning, sir."]);
  });

  it("shows the failure and sends nothing when the API fails", async () => {
    await using app = await startApp({ claude: [new Error("API down")] });

    expect(await app.dashboard.runJob("telegram", job)).toBeTruthy();
    expect(app.telegram.sent).toEqual([]);
  });
});
