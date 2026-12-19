import { describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import {
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
} from "../../../tests/fixtures/mocks.ts";
import {
  apiFails,
  calls,
  cutOff,
  gets,
  getsError,
  ignored,
  refuses,
  replies,
  says,
  startApp,
  user,
} from "../../../tests/harness/index.ts";
import { appError } from "../../errors.ts";
import { NO_RESPONSE_MESSAGE, REFUSAL_MESSAGE } from "../../services/llm.ts";
import { handleMessage } from "./index.ts";
import { DEFAULT_APOLOGY } from "./prompt.ts";

const toolTurn = (calls: [name: string, input: unknown][], text?: string, prefix = "tu") =>
  makeMessageResponse(
    [
      makeThinkingBlock("planning", "sig-1"),
      ...(text ? [makeTextBlock(text)] : []),
      ...calls.map(([name, input], i) => makeToolUseBlock(name, input, `${prefix}_${i + 1}`)),
    ],
    { stop_reason: "tool_use" },
  );

const apology = (reason: string) => `${DEFAULT_APOLOGY} ${reason}`;
const crash = () => {
  throw new Error("private bug detail");
};

describe("Telegram tool-calling chat", () => {
  it("finds an omitted memory, edits by returned ID and searches the new text", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, memoryRecentUndated: 0 } },
      memories: [
        { id: 3, text: "Lunch", date: "2020-01-02" },
        { id: 7, text: "Dentist with Dr Who", date: "2020-01-01" },
      ],
    });

    await app.telegram.conversation(
      user("Move dentist to noon, date TBD"),
      calls("search_memories", { query: "dentist" }),
      gets(/\[ID: 7\]/),
      calls("edit_memories", {
        edits: [{ id: 7, text: "Dentist with Dr Who at noon", date: null }],
      }),
      calls("search_memories", { query: "noon" }),
      gets("updated #7"),
      gets(/Dentist with Dr Who at noon/),
      says("Updated, sir."),
    );

    expect(app.claude.saw.memories).toEqual([]);
    expect(app.claude.saw.omitted).toBe(2);
    expect(await app.memories()).toMatchObject([
      { id: 3, text: "Lunch", date: "2020-01-02" },
      { id: 7, text: "Dentist with Dr Who at noon", date: null },
    ]);

    await app.telegram.conversation(user("Thanks"), says("Any time."));

    expect(app.claude.saw.history).toEqual([
      user("Move dentist to noon, date TBD"),
      says("Updated, sir."),
    ]);
  });

  it("shows Claude earlier messages of the chat, oldest first", async () => {
    await using app = await startApp({
      messages: [
        user("Hello"),
        says("Good day, sir."),
        user("What is my name?"),
        says("Not yet known."),
      ],
    });

    await app.telegram.conversation(user("Call me Jim"), says("Very well, Jim."));

    expect(app.claude.saw.history).toEqual([
      user("Hello"),
      says("Good day, sir."),
      user("What is my name?"),
      says("Not yet known."),
    ]);
  });

  it("rejects unknown tools and invalid inputs without touching existing rows", async () => {
    await using app = await startApp({
      memories: [{ id: 1, text: "Keep" }],
      metrics: [{ metric: "mood", date: "2026-01-01", source: "telegram", value: 5 }],
    });

    await app.telegram.conversation(
      user("Do things"),
      calls("toString", {}),
      calls("unknown", {}),
      calls("search_memories", {}),
      calls("create_memories", { memories: [{ text: "Bad", date: "2026-02-30" }] }),
      calls("create_memories", { memories: [{ text: "Bad", externalId: "x" }] }),
      calls("record_metrics", { metrics: [{ metric: "mood", value: 1, source: "x" }] }),
      calls("edit_memories", { edits: [{ id: 1 }] }),
      getsError("unknown tool: toString"),
      getsError("unknown tool: unknown"),
      getsError(/invalid input for search_memories/),
      getsError(/invalid input for create_memories/),
      getsError(/invalid input for create_memories/),
      getsError(/invalid input for record_metrics/),
      getsError(/invalid input for edit_memories/),
      says("No changes."),
    );

    expect(await app.memories()).toMatchObject([{ id: 1, text: "Keep" }]);
    expect(await app.metrics()).toMatchObject([{ metric: "mood", value: 5 }]);
  });

  it("records the last reading and reports duplicate and missing delete targets once", async () => {
    const key = { metric: "mood", date: "2026-01-01" };
    await using app = await startApp({
      memories: [{ id: 1, text: "Forget" }],
      metrics: [{ ...key, value: 4, source: "other" }],
    });

    await app.telegram.conversation(
      user("Tidy up"),
      calls("record_metrics", {
        metrics: [
          { ...key, value: 1 },
          { ...key, value: 7, unit: "score" },
        ],
      }),
      calls("delete_metrics", { metrics: [key, key, { metric: "energy", date: key.date }] }),
      calls("delete_memories", { ids: [1, 1, 99] }),
      calls("delete_metrics", { metrics: [key] }),
      gets("recorded mood 2026-01-01: 7 score"),
      gets("deleted mood 2026-01-01 across 2 sources\nnot found: energy 2026-01-01"),
      gets("deleted #1\nnot found: #99"),
      getsError("not found: mood 2026-01-01"),
      says("Removed what I found."),
      replies("Removed what I found.\n\n_4 changes saved, 3 failed_"),
    );

    expect(await app.metrics()).toEqual([]);
    expect(await app.memories()).toEqual([]);
  });

  it("continues after a failed write without leaking database details", async () => {
    await using app = await startApp({
      memories: [
        { id: 1, text: "Tea" },
        { id: 2, text: "Milk" },
      ],
      sql: [
        `CREATE TRIGGER fail_first BEFORE INSERT ON memories WHEN NEW.text = 'Lost'
          BEGIN SELECT RAISE(ABORT, 'private database detail'); END`,
      ],
    });

    await app.telegram.conversation(
      user("Remember things"),
      calls("create_memories", { memories: [{ text: "Lost" }] }),
      calls("create_memories", { memories: [{ text: "Kept" }] }),
      calls("edit_memories", {
        edits: [
          { id: 1, text: "Milk" },
          { id: 99, text: "Ghost" },
          { id: 2, text: "Oat milk" },
        ],
      }),
      getsError("database error, nothing was saved"),
      gets("saved #3: Kept"),
      gets("could not update #1\nnot found: #99\nupdated #2"),
      says("Some of that was saved."),
      replies("Some of that was saved.\n\n_2 changes saved, 3 failed_"),
    );

    expect(await app.memories()).toMatchObject([
      { text: "Tea" },
      { text: "Oat milk" },
      { text: "Kept" },
    ]);
  });

  it("reports a tool that throws to Claude, keeps earlier saves and still replies", async () => {
    await using app = await startApp({ memory: { deleteMemories: crash, searchMemories: crash } });
    const unknown = "unexpected error, the outcome is unknown";

    await app.telegram.conversation(
      user("Do three things"),
      calls("create_memories", { memories: [{ text: "Kept" }] }),
      calls("delete_memories", { ids: [1] }),
      calls("search_memories", { query: "tea" }),
      gets("saved #1: Kept"),
      getsError(unknown),
      getsError(unknown),
      says("Saved, but something broke."),
      replies("Saved, but something broke.\n\n_1 change saved, 1 failed_"),
    );

    expect(await app.memories()).toMatchObject([{ text: "Kept" }]);
  });

  it("sends a fallback and runs no tools when the response is refused or cut off", async () => {
    const save = calls("create_memories", { memories: [{ text: "x" }] });
    const cases = [
      [save, refuses(), replies(REFUSAL_MESSAGE)],
      [save, cutOff(), replies(NO_RESPONSE_MESSAGE)],
      [says("Partial"), cutOff(), replies(NO_RESPONSE_MESSAGE)],
    ];
    for (const steps of cases) {
      await using app = await startApp();

      await app.telegram.conversation(user("Remember something"), ...steps);

      expect(await app.memories()).toEqual([]);
    }
  });

  it("counts writes across rounds, not failed searches, and keeps rows when the API fails later", async () => {
    await using app = await startApp({
      memory: { searchMemories: () => errAsync(appError("db", "private details")) },
    });

    await app.telegram.conversation(
      user("Remember this"),
      calls("delete_memories", { ids: [99] }),
      calls("search_memories", { query: "tea" }),
      getsError("not found: #99"),
      getsError("database error, search failed"),
      calls("create_memories", { memories: [{ text: "Kept" }] }),
      gets("saved #1: Kept"),
      calls("delete_memories", { ids: [98] }),
      getsError("not found: #98"),
      apiFails(),
      replies(`${NO_RESPONSE_MESSAGE}\n\n_1 change saved, 2 failed_`),
    );

    expect(await app.memories()).toMatchObject([{ text: "Kept" }]);
  });

  it("caps tool rounds and forces a final call without tool use", async () => {
    const search = (n: number) =>
      toolTurn([["search_memories", { query: "x" }]], undefined, `s${n}`);
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          search(1),
          search(2),
          search(3),
          search(4),
          toolTurn(
            [["create_memories", { memories: [{ text: "Forbidden" }] }]],
            "Enough searching.",
            "s5",
          ),
        ],
      },
    });

    await handleMessage(h.createCtx({ text: "Find things" }), h.deps);

    expect(h.mockAnthropic.requests).toHaveLength(5);
    expect(h.mockAnthropic.requests[3].tool_choice).toBeUndefined();
    expect(h.mockAnthropic.requests[4].tool_choice).toEqual({ type: "none" });
    expect(h.mockAnthropic.requests[4].tools).toEqual(h.mockAnthropic.requests[0].tools);
    expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
    expect(h.mockApi.sent).toEqual([{ chatId: "123", text: NO_RESPONSE_MESSAGE }]);
  });

  it("does not send or store a premature save claim when a duplicate is skipped", async () => {
    await using app = await startApp({ memories: [{ text: "Tea", source: "telegram" }] });

    await app.telegram.conversation(
      user("I like tea"),
      says("I saved a new note"),
      calls("create_memories", { memories: [{ text: "Tea" }] }),
      gets("1 already stored, not saved again"),
      says(""),
      replies(NO_RESPONSE_MESSAGE),
    );

    expect(await app.chat()).toEqual([user("I like tea"), says(NO_RESPONSE_MESSAGE)]);
  });

  it("retries only delivery and stamps writes with the default date and source", async () => {
    await using app = await startApp({ failSends: 1 });

    await app.telegram.conversation(
      user("Hello"),
      calls("create_memories", { memories: [{ text: "Tea" }] }),
      calls("record_metrics", { metrics: [{ metric: "mood", value: 7 }] }),
      gets(/saved #1/),
      gets(/recorded mood/),
      says("Noted."),
    );

    const plugin = (await app.container.plugins.getConfig("telegram"))._unsafeUnwrap()!;
    const stamp = { source: "telegram", sourcePluginId: plugin.id };
    expect(app.telegram.attempts()).toBe(2);
    expect(await app.memories()).toMatchObject([stamp]);
    expect(await app.metrics()).toMatchObject([{ ...stamp, date: app.claude.saw.today }]);
    expect(await app.chat()).toEqual([user("Hello"), says("Noted.")]);
  });

  it("sends an apology when the LLM or the database fails", async () => {
    await using llm = await startApp();
    await llm.telegram.conversation(
      user("Hello"),
      apiFails(),
      replies(apology("I am experiencing some difficulty processing your request.")),
    );

    await using db = await startApp();
    await db.closeDatabase();
    await db.telegram.conversation(
      user("Hello"),
      replies(apology("I am having trouble accessing my records at the moment.")),
    );
  });

  it("answers empty text with an apology and ignores slash commands, without calling the LLM", async () => {
    await using app = await startApp();

    await app.telegram.conversation(
      user("/nope"),
      ignored(),
      user(""),
      replies(apology("I seem to have misunderstood something in your message.")),
    );

    expect(await app.chat()).toEqual([
      says(apology("I seem to have misunderstood something in your message.")),
    ]);
  });

  it("adds the intake prompt only while fewer than 25 memories exist, counting omitted ones", async () => {
    await using empty = await startApp();
    await empty.telegram.conversation(user("Hi"), says("Hello!"));
    expect(empty.claude.saw.intake).toBe(true);

    await using full = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, memoryRecentUndated: 0 } },
      memories: Array.from({ length: 25 }, (_, i) => ({ text: `Memory ${i}`, date: null })),
    });
    await full.telegram.conversation(user("Hi"), says("Hello!"));
    expect(full.claude.saw.omitted).toBe(25);
    expect(full.claude.saw.intake).toBe(false);
  });

  it("puts memories and top metrics in the system prompt", async () => {
    const reading = (metric: string, date: string, value: number) => ({
      date,
      metric,
      value,
      unit: "score",
      source: "telegram",
    });
    await using app = await startApp({
      memories: [{ text: "Meeting with Bob at 3pm", date: "2024-01-15" }, { text: "Likes tea" }],
      metrics: [
        reading("mood", "2024-06-10", 8),
        reading("mood", "2024-06-11", 7),
        reading("energy", "2024-06-10", 6),
      ],
    });

    await app.telegram.conversation(user("Hi"), says("Hello!"));

    expect(app.claude.saw.memories).toEqual(["Meeting with Bob at 3pm", "Likes tea"]);
    expect(app.claude.saw.metrics).toEqual(["mood (2 entries)", "energy (1 entries)"]);
  });
});
