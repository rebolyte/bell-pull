import { describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { errAsync } from "neverthrow";
import {
  call,
  SENDER,
  startApp,
  stop,
  STRANGER_CHAT,
  toolResults,
  turn,
} from "../../../tests/harness/index.ts";
import { appError } from "../../errors.ts";
import { NO_RESPONSE_MESSAGE, REFUSAL_MESSAGE } from "../../services/llm.ts";
import { DEFAULT_APOLOGY, DEFAULT_INTAKE_PROMPT } from "./prompt.ts";

const apology = (reason: string) => `${DEFAULT_APOLOGY} ${reason}`;
const crash = () => {
  throw new Error("private bug detail");
};
const ok = (text: unknown) => ({ text, error: false });
const err = (text: unknown) => ({ text, error: true });
const re = (pattern: RegExp) => expect.stringMatching(pattern);

describe("Telegram tool-calling chat", () => {
  it("finds an omitted memory, edits by returned ID, then shows Claude the chat so far", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, memoryRecentUndated: 0 } },
      memories: [
        { id: 3, text: "Lunch", date: "2020-01-02" },
        { id: 7, text: "Dentist with Dr Who", date: "2020-01-01" },
      ],
      claude: [
        turn(call("search_memories", { query: "dentist" })),
        turn(
          call("edit_memories", {
            edits: [{ id: 7, text: "Dentist with Dr Who at noon", date: null }],
          }),
          call("search_memories", { query: "noon" }),
        ),
        "Updated, sir.",
        "Any time.",
      ],
    });

    await app.send("Move dentist to noon, date TBD");

    expect(app.requests[0].system).not.toContain("Dentist");
    expect(app.requests[0].system).toContain("Stored but not listed here: 2");
    expect(toolResults(app.requests[1])).toMatchObject([ok(re(/\[ID: 7\]/))]);
    expect(toolResults(app.requests[2])).toMatchObject([
      ok("updated #7"),
      ok(re(/Dentist with Dr Who at noon/)),
    ]);
    expect(app.telegram.sent).toEqual(["Updated, sir."]);
    expect(await app.memories()).toMatchObject([
      { id: 3, text: "Lunch", date: "2020-01-02" },
      { id: 7, text: "Dentist with Dr Who at noon", date: null },
    ]);

    await app.send("Thanks");

    expect(app.requests).toHaveLength(4);
    expect(app.requests[3].messages).toEqual([
      { role: "user", content: `${SENDER} says: Move dentist to noon, date TBD` },
      { role: "assistant", content: "Updated, sir." },
      { role: "user", content: `${SENDER} says: Thanks` },
    ]);
  });

  it("replays each round exactly, results in call order, with fixed prompt, tools and cache", async () => {
    const first = turn(
      call("search_memories", { query: "a" }),
      call("search_memories", { query: "b" }),
    );
    await using app = await startApp({ claude: [first, "Done."] });

    await app.send("Go");

    const [one, two] = app.requests;
    expect(app.requests).toHaveLength(2);
    expect(two.messages.slice(0, -1)).toEqual([
      ...one.messages,
      { role: "assistant", content: first.content },
    ]);
    expect(toolResults(two).map((r) => r.id)).toEqual(["toolu_0", "toolu_1"]);
    expect(two.system).toBe(one.system!);
    expect(two.tools).toEqual(one.tools!);
    expect(app.requests.map((r) => r.cache_control)).toEqual([
      { type: "ephemeral" },
      { type: "ephemeral" },
    ]);
  });

  it("rejects unknown tools and invalid inputs without touching existing rows", async () => {
    await using app = await startApp({
      memories: [{ id: 1, text: "Keep" }],
      metrics: [{ metric: "mood", date: "2026-01-01", source: "telegram", value: 5 }],
      claude: [
        turn(
          call("toString", {}),
          call("unknown", {}),
          call("search_memories", {}),
          call("create_memories", { memories: [{ text: "Bad", date: "2026-02-30" }] }),
          call("create_memories", { memories: [{ text: "Bad", externalId: "x" }] }),
          call("record_metrics", { metrics: [{ metric: "mood", value: 1, source: "x" }] }),
          call("edit_memories", { edits: [{ id: 1 }] }),
        ),
        "No changes.",
      ],
    });

    await app.send("Do things");

    expect(toolResults(app.requests[1])).toMatchObject([
      err("unknown tool: toString"),
      err("unknown tool: unknown"),
      err(re(/invalid input for search_memories/)),
      err(re(/invalid input for create_memories/)),
      err(re(/invalid input for create_memories/)),
      err(re(/invalid input for record_metrics/)),
      err(re(/invalid input for edit_memories/)),
    ]);
    expect(app.telegram.sent).toEqual(["No changes."]);
    expect(await app.memories()).toMatchObject([{ id: 1, text: "Keep" }]);
    expect(await app.metrics()).toMatchObject([{ metric: "mood", value: 5 }]);
  });

  it("records the last reading and reports duplicate and missing delete targets once", async () => {
    const key = { metric: "mood", date: "2026-01-01" };
    await using app = await startApp({
      memories: [{ id: 1, text: "Forget" }],
      metrics: [{ ...key, value: 4, source: "other" }],
      claude: [
        turn(
          call("record_metrics", {
            metrics: [
              { ...key, value: 1 },
              { ...key, value: 7, unit: "score" },
            ],
          }),
          call("delete_metrics", { metrics: [key, key, { metric: "energy", date: key.date }] }),
          call("delete_memories", { ids: [1, 1, 99] }),
          call("delete_metrics", { metrics: [key] }),
        ),
        "Removed what I found.",
      ],
    });

    await app.send("Tidy up");

    expect(toolResults(app.requests[1])).toMatchObject([
      ok("recorded mood 2026-01-01: 7 score"),
      ok("deleted mood 2026-01-01 across 2 sources\nnot found: energy 2026-01-01"),
      ok("deleted #1\nnot found: #99"),
      err("not found: mood 2026-01-01"),
    ]);
    expect(app.telegram.sent).toEqual(["Removed what I found.\n\n_4 changes saved, 3 failed_"]);
    expect(await app.metrics()).toEqual([]);
    expect(await app.memories()).toEqual([]);
  });

  it("continues after a failed write without leaking database details", async () => {
    await using app = await startApp({
      memories: [
        { id: 1, text: "Tea" },
        { id: 2, text: "Milk" },
      ],
      claude: [
        turn(
          call("create_memories", { memories: [{ text: "Lost" }] }),
          call("create_memories", { memories: [{ text: "Kept" }] }),
          call("edit_memories", {
            edits: [
              { id: 1, text: "Milk" },
              { id: 99, text: "Ghost" },
              { id: 2, text: "Oat milk" },
            ],
          }),
        ),
        "Some of that was saved.",
      ],
    });
    await sql`CREATE TRIGGER fail_first BEFORE INSERT ON memories WHEN NEW.text = 'Lost'
      BEGIN SELECT RAISE(ABORT, 'private database detail'); END`.execute(app.db);

    await app.send("Remember things");

    expect(toolResults(app.requests[1])).toMatchObject([
      err("database error, nothing was saved"),
      ok("saved #3: Kept"),
      ok("could not update #1\nnot found: #99\nupdated #2"),
    ]);
    expect(app.telegram.sent).toEqual(["Some of that was saved.\n\n_2 changes saved, 3 failed_"]);
    expect(await app.memories()).toMatchObject([
      { text: "Tea" },
      { text: "Oat milk" },
      { text: "Kept" },
    ]);
  });

  it("reports a tool that throws to Claude, keeps earlier saves and still replies", async () => {
    const unknown = "unexpected error, the outcome is unknown";
    await using app = await startApp({
      memory: { deleteMemories: crash, searchMemories: crash },
      claude: [
        turn(
          call("create_memories", { memories: [{ text: "Kept" }] }),
          call("delete_memories", { ids: [1] }),
          call("search_memories", { query: "tea" }),
        ),
        "Saved, but something broke.",
      ],
    });

    await app.send("Do three things");

    expect(toolResults(app.requests[1])).toMatchObject([
      ok("saved #1: Kept"),
      err(unknown),
      err(unknown),
    ]);
    expect(app.telegram.sent).toEqual([
      "Saved, but something broke.\n\n_1 change saved, 1 failed_",
    ]);
    expect(await app.memories()).toMatchObject([{ text: "Kept" }]);
  });

  it("sends a fallback and runs no tools when the response is refused or cut off", async () => {
    const save = turn(call("create_memories", { memories: [{ text: "x" }] }));
    const cases = [
      [{ ...save, stop_reason: "refusal" as const }, REFUSAL_MESSAGE],
      [{ ...save, stop_reason: "max_tokens" as const }, NO_RESPONSE_MESSAGE],
      [stop("max_tokens", "Partial"), NO_RESPONSE_MESSAGE],
    ] as const;
    for (const [response, fallback] of cases) {
      await using app = await startApp({ claude: [response] });

      await app.send("Remember something");

      expect(app.requests).toHaveLength(1);
      expect(app.telegram.sent).toEqual([fallback]);
      expect(await app.memories()).toEqual([]);
    }
  });

  it("counts writes across rounds, not failed searches, and keeps rows when the API fails later", async () => {
    await using app = await startApp({
      memory: { searchMemories: () => errAsync(appError("db", "private details")) },
      claude: [
        turn(call("delete_memories", { ids: [99] }), call("search_memories", { query: "tea" })),
        turn(call("create_memories", { memories: [{ text: "Kept" }] })),
        turn(call("delete_memories", { ids: [98] })),
        new Error("API down"),
      ],
    });

    await app.send("Remember this");

    expect(toolResults(app.requests[1])).toMatchObject([
      err("not found: #99"),
      err("database error, search failed"),
    ]);
    expect(toolResults(app.requests[2])).toMatchObject([ok("saved #1: Kept")]);
    expect(toolResults(app.requests[3])).toMatchObject([err("not found: #98")]);
    expect(app.telegram.sent).toEqual([`${NO_RESPONSE_MESSAGE}\n\n_1 change saved, 2 failed_`]);
    expect(await app.memories()).toMatchObject([{ text: "Kept" }]);
  });

  it("caps tool rounds: the fifth request forbids tools and a tool call there gets the fallback", async () => {
    const search = turn(call("search_memories", { query: "x" }));
    await using app = await startApp({
      claude: [
        search,
        search,
        search,
        search,
        turn(call("create_memories", { memories: [{ text: "No" }] })),
      ],
    });

    await app.send("Find things");

    expect(app.requests.map((r) => r.tool_choice)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      { type: "none" },
    ]);
    expect(app.telegram.sent).toEqual([NO_RESPONSE_MESSAGE]);
    expect(await app.memories()).toEqual([]);
  });

  it("does not send or store a premature save claim when a duplicate is skipped", async () => {
    await using app = await startApp({
      memories: [{ text: "Tea", source: "telegram" }],
      claude: [
        turn("I saved a new note", call("create_memories", { memories: [{ text: "Tea" }] })),
        "",
      ],
    });

    await app.send("I like tea");

    expect(toolResults(app.requests[1])).toMatchObject([ok("1 already stored, not saved again")]);
    expect(app.telegram.sent).toEqual([NO_RESPONSE_MESSAGE]);
    expect(await app.chat()).toEqual(["user: I like tea", `bot: ${NO_RESPONSE_MESSAGE}`]);
  });

  it("retries only delivery and stamps writes with the default date and source", async () => {
    await using app = await startApp({
      failSends: 1,
      claude: [
        turn(
          call("create_memories", { memories: [{ text: "Tea" }] }),
          call("record_metrics", { metrics: [{ metric: "mood", value: 7 }] }),
        ),
        "Noted.",
      ],
    });

    await app.send("Hello");

    const plugin = (await app.container.plugins.getConfig("telegram"))._unsafeUnwrap()!;
    const stamp = { source: "telegram", sourcePluginId: plugin.id };
    const today = app.requests[0].system!.match(/Today's date is (\S+)/)![1];
    expect(app.requests).toHaveLength(2);
    expect(app.telegram.attempts).toBe(2);
    expect(app.telegram.sent).toEqual(["Noted."]);
    expect(await app.memories()).toMatchObject([stamp]);
    expect(await app.metrics()).toMatchObject([{ ...stamp, date: today }]);
    expect(await app.chat()).toEqual(["user: Hello", "bot: Noted."]);
  });

  it("sends an apology when the LLM or the database fails", async () => {
    await using llm = await startApp({ claude: [new Error("API down")] });
    await llm.send("Hello");
    expect(llm.telegram.sent).toEqual([
      apology("I am experiencing some difficulty processing your request."),
    ]);

    await using db = await startApp();
    await db.db.destroy();
    await db.send("Hello");
    expect(db.telegram.sent).toEqual([
      apology("I am having trouble accessing my records at the moment."),
    ]);
  });

  it("ignores messages from other chats: nothing is sent, asked or stored", async () => {
    await using app = await startApp();

    await app.send("Hello", STRANGER_CHAT);

    expect(app.telegram.sent).toEqual([]);
    expect(app.requests).toEqual([]);
    expect(await app.chat()).toEqual([]);
  });

  it("answers empty text with an apology and ignores slash commands, without calling the LLM", async () => {
    await using app = await startApp();
    const misunderstood = apology("I seem to have misunderstood something in your message.");

    await app.send("/nope");
    expect(app.telegram.sent).toEqual([]);

    await app.send("");
    expect(app.telegram.sent).toEqual([misunderstood]);
    expect(app.requests).toEqual([]);
    expect(await app.chat()).toEqual([`bot: ${misunderstood}`]);
  });

  it("adds the intake prompt only while fewer than 25 memories exist, counting omitted ones", async () => {
    await using empty = await startApp({ claude: ["Hello!"] });
    await empty.send("Hi");
    expect(empty.requests[0].system).toContain(DEFAULT_INTAKE_PROMPT);

    await using full = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, memoryRecentUndated: 0 } },
      memories: Array.from({ length: 25 }, (_, i) => ({ text: `Memory ${i}`, date: null })),
      claude: ["Hello!"],
    });
    await full.send("Hi");
    expect(full.requests[0].system).toContain("Stored but not listed here: 25");
    expect(full.requests[0].system).not.toContain(DEFAULT_INTAKE_PROMPT);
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
      claude: ["Hello!"],
    });

    await app.send("Hi");

    expect(app.requests[0].system).toMatch(/\[ID: \d+\] - Meeting with Bob at 3pm/);
    expect(app.requests[0].system).toMatch(/\[ID: \d+\] - Likes tea/);
    expect(app.requests[0].system).toMatch(/- mood \(2 entries\)\n- energy \(1 entries\)/);
  });
});
