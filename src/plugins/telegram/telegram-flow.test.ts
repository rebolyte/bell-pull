import { describe, expect, it, spyOn } from "bun:test";
import { sql } from "kysely";
import { errAsync } from "neverthrow";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import {
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
} from "../../../tests/fixtures/mocks.ts";
import { appError } from "../../errors.ts";
import { NO_RESPONSE_MESSAGE, REFUSAL_MESSAGE } from "../../services/llm.ts";
import { handleMessage } from "./index.ts";
import { configSchema } from "./schema.ts";

const toolTurn = (calls: [name: string, input: unknown][], text?: string, prefix = "tu") =>
  makeMessageResponse(
    [
      makeThinkingBlock("planning", "sig-1"),
      ...(text ? [makeTextBlock(text)] : []),
      ...calls.map(([name, input], i) => makeToolUseBlock(name, input, `${prefix}_${i + 1}`)),
    ],
    { stop_reason: "tool_use" },
  );

describe("Telegram tool-calling chat", () => {
  it("finds an omitted memory, edits by returned ID and searches the new text", async () => {
    const find = toolTurn([["search_memories", { query: "dentist" }]], undefined, "find");
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          find,
          ({ messages }) => {
            const content = messages.at(-1)?.content;
            const result = Array.isArray(content) ? content[0] : undefined;
            const line = result?.type === "tool_result" ? result.content : undefined;
            const id = typeof line === "string" && line.match(/\[ID: (\d+)\]/)?.[1];
            return toolTurn([
              [
                "edit_memories",
                { edits: [{ id: Number(id), text: "Dentist with Dr Who at noon", date: null }] },
              ],
              ["search_memories", { query: "noon" }],
            ]);
          },
          "Updated, sir.",
          "Any time.",
        ],
      },
    });

    await h.container.plugins.setConfig("telegram", {
      ...configSchema.parse({}),
      memoryInlineThreshold: 1,
      memoryRecentUndated: 0,
    });
    await h.container.db
      .insertInto("memories")
      .values([
        { id: 3, text: "Lunch", date: "2020-01-02" },
        { id: 7, text: "Dentist with Dr Who", date: "2020-01-01" },
      ])
      .execute();

    await handleMessage(h.createCtx({ text: "Move dentist to noon, date TBD" }), h.deps);

    const { requests } = h.mockAnthropic;
    expect(requests[0].system).not.toContain("Dr Who");
    expect(requests[0].system).toContain(
      "Stored but not listed here: 2. Use search_memories to find them.",
    );
    expect(requests[1].messages.at(-2)).toEqual({ role: "assistant", content: find.content });
    expect(requests[1].messages.at(-1)?.content).toMatchObject([
      { tool_use_id: "find_1", content: expect.stringContaining("[ID: 7]") },
    ]);
    expect(requests[2].messages.at(-1)).toMatchObject({
      role: "user",
      content: [
        { tool_use_id: "tu_1", content: "updated #7" },
        { tool_use_id: "tu_2", content: expect.stringContaining("Dentist with Dr Who at noon") },
      ],
    });
    expect(requests[2].messages.at(-2)).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "planning", signature: "sig-1" },
        { type: "tool_use", id: "tu_1", name: "edit_memories" },
        { type: "tool_use", id: "tu_2", name: "search_memories" },
      ],
    });
    for (const request of requests.slice(0, 3)) {
      expect(request.system).toBe(requests[0].system);
      expect(request.tools).toEqual(requests[0].tools);
      expect(request.cache_control).toEqual({ type: "ephemeral" });
    }
    expect(
      await h.container.db
        .selectFrom("memories")
        .select(["id", "text", "date"])
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: 3, text: "Lunch", date: "2020-01-02" },
      { id: 7, text: "Dentist with Dr Who at noon", date: null },
    ]);
    expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "Updated, sir." }]);

    await handleMessage(h.createCtx({ text: "Thanks" }), h.deps);
    expect(requests[3].messages).toEqual([
      { role: "user", content: "TestUser says: Move dentist to noon, date TBD" },
      { role: "assistant", content: "Updated, sir." },
      { role: "user", content: "TestUser says: Thanks" },
    ]);
  });

  it("rejects unknown tools and invalid inputs without touching existing rows", async () => {
    const calls: [string, unknown][] = [
      ["toString", {}],
      ["unknown", {}],
      ["search_memories", {}],
      ["create_memories", { memories: [{ text: "Bad", date: "2026-02-30" }] }],
      ["create_memories", { memories: [{ text: "Bad", externalId: "x" }] }],
      ["record_metrics", { metrics: [{ metric: "mood", value: 1, source: "x" }] }],
      ["edit_memories", { edits: [{ id: 1 }] }],
    ];
    await using h = await createTestHarness({
      anthropic: { responses: [toolTurn(calls), "No changes."] },
    });

    await h.container.db.insertInto("memories").values({ id: 1, text: "Keep" }).execute();
    await h.container.metrics.record([
      { metric: "mood", date: "2026-01-01", source: "telegram", value: 5 },
    ]);
    await handleMessage(h.createCtx(), h.deps);

    expect(h.mockApi.sent[0].text).toBe("No changes.");
    expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual(
      calls.map(([name], index) => ({
        type: "tool_result",
        tool_use_id: `tu_${index + 1}`,
        is_error: true,
        content:
          index < 2
            ? `unknown tool: ${name}`
            : expect.stringContaining(`invalid input for ${name}`),
      })),
    );
    expect(await h.container.db.selectFrom("memories").select(["id", "text"]).execute()).toEqual([
      { id: 1, text: "Keep" },
    ]);
    expect(
      await h.container.db.selectFrom("metrics").select(["metric", "value"]).execute(),
    ).toEqual([{ metric: "mood", value: 5 }]);
  });

  it("records the last reading and reports duplicate and missing delete targets once", async () => {
    const key = { metric: "mood", date: "2026-01-01" };
    const other = { metric: "energy", date: key.date };
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn([
            [
              "record_metrics",
              {
                metrics: [
                  { ...key, value: 1 },
                  { ...key, value: 7, unit: "score" },
                ],
              },
            ],
            ["delete_metrics", { metrics: [key, key, other] }],
            ["delete_memories", { ids: [1, 1, 99] }],
            ["delete_metrics", { metrics: [key] }],
          ]),
          "Removed what I found.",
        ],
      },
    });

    await h.container.db.insertInto("memories").values({ id: 1, text: "Forget" }).execute();
    await h.container.metrics.record([{ ...key, value: 4, source: "other" }]);
    await handleMessage(h.createCtx(), h.deps);

    expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
      { type: "tool_result", tool_use_id: "tu_1", content: "recorded mood 2026-01-01: 7 score" },
      {
        type: "tool_result",
        tool_use_id: "tu_2",
        content: "deleted mood 2026-01-01 across 2 sources\nnot found: energy 2026-01-01",
      },
      { type: "tool_result", tool_use_id: "tu_3", content: "deleted #1\nnot found: #99" },
      {
        type: "tool_result",
        tool_use_id: "tu_4",
        content: "not found: mood 2026-01-01",
        is_error: true,
      },
    ]);
    expect(await h.container.db.selectFrom("metrics").selectAll().execute()).toEqual([]);
    expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
    expect(h.mockApi.sent[0].text).toBe("Removed what I found.\n\n_4 changes saved, 3 failed_");
  });

  it("continues after a failed write without leaking database details", async () => {
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn([
            ["create_memories", { memories: [{ text: "Lost" }] }],
            ["create_memories", { memories: [{ text: "Kept" }] }],
            [
              "edit_memories",
              {
                edits: [
                  { id: 1, text: "Milk" },
                  { id: 99, text: "Ghost" },
                  { id: 2, text: "Oat milk" },
                ],
              },
            ],
          ]),
          "Some of that was saved.",
        ],
      },
    });

    await h.container.db
      .insertInto("memories")
      .values([
        { id: 1, text: "Tea" },
        { id: 2, text: "Milk" },
      ])
      .execute();
    await sql`CREATE TRIGGER fail_first BEFORE INSERT ON memories WHEN NEW.text = 'Lost'
        BEGIN SELECT RAISE(ABORT, 'private database detail'); END`.execute(h.container.db);
    await handleMessage(h.createCtx(), h.deps);

    expect(h.mockAnthropic.requests[1].messages.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tu_1",
          is_error: true,
          content: "database error, nothing was saved",
        },
        { type: "tool_result", tool_use_id: "tu_2", content: "saved #3: Kept" },
        {
          type: "tool_result",
          tool_use_id: "tu_3",
          content: "could not update #1\nnot found: #99\nupdated #2",
        },
      ],
    });
    const rows = await h.container.db.selectFrom("memories").select("text").orderBy("id").execute();
    expect(rows.map((r) => r.text)).toEqual(["Tea", "Oat milk", "Kept"]);
    expect(h.mockApi.sent[0].text).toBe("Some of that was saved.\n\n_2 changes saved, 3 failed_");
    expect(JSON.stringify(h.mockAnthropic.requests)).not.toContain("private database detail");
  });

  it("reports a tool that throws to Claude, keeps earlier saves and still replies", async () => {
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn([
            ["create_memories", { memories: [{ text: "Kept" }] }],
            ["delete_memories", { ids: [1] }],
            ["search_memories", { query: "tea" }],
          ]),
          "Saved, but something broke.",
        ],
      },
    });
    const crash = () => {
      throw new Error("private bug detail");
    };
    const memory = { ...h.deps.memory, deleteMemories: crash, searchMemories: crash };

    await handleMessage(h.createCtx(), { ...h.deps, memory });

    const content = "unexpected error, the outcome is unknown";
    expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
      { type: "tool_result", tool_use_id: "tu_1", content: "saved #1: Kept" },
      { type: "tool_result", tool_use_id: "tu_2", is_error: true, content },
      { type: "tool_result", tool_use_id: "tu_3", is_error: true, content },
    ]);
    const rows = await h.container.db.selectFrom("memories").select("text").execute();
    expect(rows).toEqual([{ text: "Kept" }]);
    expect(h.mockApi.sent[0].text).toBe(
      "Saved, but something broke.\n\n_1 change saved, 1 failed_",
    );
  });

  it("sends a fallback and runs no tools when the response is refused or cut off", async () => {
    const call = makeToolUseBlock("create_memories", { memories: [{ text: "x" }] });
    const cases = [
      { response: makeMessageResponse([call], { stop_reason: "refusal" }), sent: REFUSAL_MESSAGE },
      {
        response: makeMessageResponse([call], { stop_reason: "max_tokens" }),
        sent: NO_RESPONSE_MESSAGE,
      },
      {
        response: makeMessageResponse("Partial", { stop_reason: "max_tokens" }),
        sent: NO_RESPONSE_MESSAGE,
      },
    ];
    for (const { response, sent } of cases) {
      await using h = await createTestHarness({ anthropic: { responses: [response] } });

      await handleMessage(h.createCtx({ text: "Remember something" }), h.deps);

      expect(h.mockAnthropic.requests).toHaveLength(1);
      expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
      expect(h.mockApi.sent).toEqual([{ chatId: "123", text: sent }]);
    }
  });

  it("counts writes across rounds, not failed searches, and keeps rows when the API fails later", async () => {
    const round = (name: string, input: unknown, id: string) =>
      toolTurn([[name, input]], undefined, id);
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn(
            [
              ["delete_memories", { ids: [99] }],
              ["search_memories", { query: "tea" }],
            ],
            undefined,
            "r1",
          ),
          round("create_memories", { memories: [{ text: "Kept" }] }, "r2"),
          round("delete_memories", { ids: [98] }, "r3"),
          new Error("API down"),
        ],
      },
    });
    const memory = {
      ...h.deps.memory,
      searchMemories: () => errAsync(appError("db", "private details")),
    };

    await handleMessage(h.createCtx({ text: "Remember this" }), { ...h.deps, memory });

    expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toMatchObject([
      { tool_use_id: "r1_1", content: "not found: #99" },
      { tool_use_id: "r1_2", is_error: true, content: "database error, search failed" },
    ]);
    const rows = await h.container.db.selectFrom("memories").selectAll().execute();
    expect(rows.map((r) => r.text)).toEqual(["Kept"]);
    expect(h.mockApi.sent).toEqual([
      { chatId: "123", text: `${NO_RESPONSE_MESSAGE}\n\n_1 change saved, 2 failed_` },
    ]);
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
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn([["create_memories", { memories: [{ text: "Tea" }] }]], "I saved a new note"),
          makeMessageResponse([]),
        ],
      },
    });

    await h.container.db
      .insertInto("memories")
      .values({ text: "Tea", source: "telegram" })
      .execute();
    await handleMessage(h.createCtx({ text: "I like tea" }), h.deps);

    expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
      { type: "tool_result", tool_use_id: "tu_1", content: "1 already stored, not saved again" },
    ]);
    expect(h.mockApi.sent).toEqual([{ chatId: "123", text: NO_RESPONSE_MESSAGE }]);
    const history = (await h.container.messages.getChatHistory({ chatId: "123" }))._unsafeUnwrap();
    expect(history.map((m) => m.message)).toEqual(["I like tea", NO_RESPONSE_MESSAGE]);
  });

  it("retries only delivery and stamps writes with the default date and source", async () => {
    await using h = await createTestHarness({
      anthropic: {
        responses: [
          toolTurn([
            ["create_memories", { memories: [{ text: "Tea" }] }],
            ["record_metrics", { metrics: [{ metric: "mood", value: 7 }] }],
          ]),
          "Noted.",
        ],
      },
    });

    const source = (await h.container.plugins.getConfig("telegram"))._unsafeUnwrap()!;
    const getConfig = spyOn(h.deps.plugins, "getConfig");
    const save = spyOn(h.deps.memory, "createMemories");
    const record = spyOn(h.deps.metrics, "record");
    h.mockApi.sendMessage.mockRejectedValueOnce(new Error("try again"));
    await handleMessage(h.createCtx(), h.deps);

    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(h.mockAnthropic.requests).toHaveLength(2);
    expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(2);
    expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "Noted." }]);
    const rows = await h.container.db.selectFrom("metrics").selectAll().execute();
    const metadata = { source: "telegram", sourcePluginId: source.id };
    expect(rows).toMatchObject([metadata]);
    expect(h.mockAnthropic.requests[0].system).toContain(`Today's date is ${rows[0].date}`);
    expect(await h.container.db.selectFrom("memories").selectAll().execute()).toMatchObject([
      metadata,
    ]);
    const history = (await h.container.messages.getChatHistory({ chatId: "123" }))._unsafeUnwrap();
    expect(history.map((m) => m.message)).toEqual(["Hello", "Noted."]);
  });

  it("advertises strict closed tool schemas without unsupported keywords", async () => {
    await using h = await createTestHarness();

    await handleMessage(h.createCtx(), h.deps);

    const tools = h.mockAnthropic.requests[0].tools!;
    expect(tools).toHaveLength(6);
    for (const tool of tools) {
      expect(tool).toMatchObject({
        strict: true,
        input_schema: { type: "object", additionalProperties: false },
      });
      const schema = JSON.stringify(tool.input_schema);
      expect(schema).not.toMatch(/"(minimum|maximum|pattern|minLength|maxLength)":/);
      const objects = [...schema.matchAll(/"type":"object"/g)].length;
      const closed = [...schema.matchAll(/"additionalProperties":false/g)].length;
      expect(closed).toBe(objects);
    }
  });

  it("sends an apology when the LLM or the database fails", async () => {
    await using llm = await createTestHarness({ anthropic: { failWith: new Error("API down") } });
    await handleMessage(llm.createCtx({ text: "Hello" }), llm.deps);
    expect(llm.mockApi.sent.map((m) => m.text)).toEqual([
      expect.stringContaining("difficulty processing"),
    ]);

    const db = await createTestHarness({ anthropic: { responses: ["test"] } });
    await db.container.db.destroy();
    await handleMessage(db.createCtx({ text: "Hello" }), db.deps);
    expect(db.mockApi.sent.map((m) => m.text)).toEqual([
      expect.stringContaining("trouble accessing"),
    ]);
  });

  it("answers empty text with an apology and ignores slash commands, without calling the LLM", async () => {
    await using h = await createTestHarness({ anthropic: { responses: ["unused"] } });

    await handleMessage(h.createCtx({ text: "/nope" }), h.deps);
    expect(h.mockApi.sendMessage).not.toHaveBeenCalled();

    await handleMessage(h.createCtx({ text: "" }), h.deps);
    expect(h.mockApi.sent[0].text).toContain("misunderstood");
    expect(h.mockAnthropic.requests).toHaveLength(0);
    const history = (await h.container.messages.getChatHistory({ chatId: "123" }))._unsafeUnwrap();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ isBot: true });
  });

  it("adds the intake prompt only while fewer than 25 memories exist, counting omitted ones", async () => {
    await using empty = await createTestHarness({ anthropic: { responses: ["Hello!"] } });
    await handleMessage(empty.createCtx({ text: "Hi" }), empty.deps);
    expect(empty.mockAnthropic.requests[0].system).toContain("intake");

    await using full = await createTestHarness({ anthropic: { responses: ["Hello!"] } });
    await full.container.plugins.setConfig("telegram", {
      ...configSchema.parse({}),
      memoryInlineThreshold: 1,
      memoryRecentUndated: 0,
    });
    await full.container.db
      .insertInto("memories")
      .values(Array.from({ length: 25 }, (_, i) => ({ text: `Memory ${i}`, date: null })))
      .execute();
    await handleMessage(full.createCtx({ text: "Hi" }), full.deps);

    const system = full.mockAnthropic.requests[0].system as string;
    expect(system).toContain("Stored but not listed here: 25");
    expect(system.toLowerCase()).not.toContain("intake interview");
  });

  it("puts memories and top metrics in the system prompt", async () => {
    await using h = await createTestHarness({ anthropic: { responses: ["Hello!"] } });

    await h.container.db
      .insertInto("memories")
      .values([{ text: "Meeting with Bob at 3pm", date: "2024-01-15" }, { text: "Likes tea" }])
      .execute();
    await h.container.metrics.record([
      { date: "2024-06-10", metric: "mood", value: 8, unit: "score", source: "telegram" },
      { date: "2024-06-11", metric: "mood", value: 7, unit: "score", source: "telegram" },
      { date: "2024-06-10", metric: "energy", value: 6, unit: "score", source: "telegram" },
    ]);

    await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

    const system = h.mockAnthropic.requests[0].system as string;
    expect(system).toContain("Meeting with Bob");
    expect(system).toContain("Likes tea");
    expect(system).toContain("mood (2 entries)");
    expect(system).toContain("energy (1 entries)");
  });
});
