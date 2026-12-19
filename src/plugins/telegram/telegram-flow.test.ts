import { describe, it, spyOn } from "bun:test";
import { expect } from "bun:test";
import type { CommandContext, Context } from "grammy";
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
import { handleHelpCommand, handleMessage, handleStartCommand } from "./index.ts";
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

describe("Telegram Message Flow", () => {
  describe("handleMessage", () => {
    it("full flow: stores message, calls LLM, runs tool, sends reply", async () => {
      const turn1 = toolTurn(
        [
          [
            "create_memories",
            { memories: [{ text: "Doctor appointment tomorrow", date: "2024-01-15" }] },
          ],
        ],
        "I will check.",
      );
      const h = await createTestHarness({
        anthropic: { responses: [turn1, "I've noted that for you."] },
      });

      try {
        await handleMessage(
          h.createCtx({ text: "Remind me about my doctor appointment tomorrow" }),
          h.deps,
        );

        const history = await h.container.messages.getChatHistory({ chatId: "123" });
        const messages = history._unsafeUnwrap();
        expect(messages).toHaveLength(2);
        expect(messages.find((m) => !m.isBot)).toMatchObject({
          message: "Remind me about my doctor appointment tomorrow",
          isBot: false,
        });

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(2);
        expect(h.mockAnthropic.requests[0].messages[0]).toMatchObject({
          role: "user",
          content: expect.stringContaining("Remind me about my doctor"),
        });
        expect(h.mockAnthropic.requests[0].cache_control).toEqual({ type: "ephemeral" });

        const second = h.mockAnthropic.requests[1].messages;
        expect(second).toHaveLength(3);
        expect(second[1]).toEqual({ role: "assistant", content: turn1.content });
        expect(second[2]).toMatchObject({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1" }],
        });

        const memories = (await h.container.memory.getAllMemories())._unsafeUnwrap();
        expect(memories).toHaveLength(1);
        expect(memories[0]).toMatchObject({
          text: "Doctor appointment tomorrow",
          date: new Date("2024-01-15"),
        });

        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "I've noted that for you." }]);
        expect(messages.find((m) => m.isBot)).toMatchObject({
          message: "I've noted that for you.",
          isBot: true,
        });
      } finally {
        await h.cleanup();
      }
    });

    it("plain chat is one call, no tool results, no footer", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["Good day, sir."] } });

      try {
        await handleMessage(h.createCtx({ text: "Hello" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(1);
        expect(h.mockAnthropic.requests[0].cache_control).toEqual({ type: "ephemeral" });
        expect(h.mockAnthropic.requests[0].tool_choice).toBeUndefined();
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "Good day, sir." }]);
      } finally {
        await h.cleanup();
      }
    });

    it("advertises six distinct strict tools with closed inputs", async () => {
      const h = await createTestHarness();
      try {
        await handleMessage(h.createCtx(), h.deps);
        const tools = h.mockAnthropic.requests[0].tools!;
        expect(tools.map((tool) => tool.name).sort()).toEqual([
          "create_memories",
          "delete_memories",
          "delete_metrics",
          "edit_memories",
          "record_metrics",
          "search_memories",
        ]);
        for (const tool of tools) {
          expect(tool).toMatchObject({
            strict: true,
            input_schema: { type: "object", additionalProperties: false },
          });
          expect(JSON.stringify(tool.input_schema)).not.toMatch(
            /"(minimum|maximum|pattern|minLength|maxLength)":/,
          );
        }
        const schema = (name: string) => tools.find((tool) => tool.name === name)!.input_schema;
        const batch = (key: string, required: string[], properties = {}) => ({
          required: [key],
          properties: {
            [key]: {
              type: "array",
              items: { type: "object", additionalProperties: false, required, properties },
            },
          },
        });
        expect(schema("create_memories")).toMatchObject(batch("memories", ["text"]));
        expect(schema("edit_memories")).toMatchObject(
          batch("edits", ["id"], { id: { type: "integer" } }),
        );
        expect(schema("delete_memories")).toMatchObject({
          required: ["ids"],
          properties: { ids: { type: "array", items: { type: "integer" } } },
        });
        expect(schema("record_metrics")).toMatchObject(batch("metrics", ["metric", "value"]));
        expect(schema("delete_metrics")).toMatchObject(batch("metrics", ["metric", "date"]));
        expect(schema("search_memories")).toMatchObject({
          properties: { limit: { type: "integer" } },
        });
      } finally {
        await h.cleanup();
      }
    });

    it("rejects unknown tools and invalid inputs without touching existing rows", async () => {
      const calls: [string, unknown][] = [
        ["toString", {}],
        ["constructor", {}],
        ["unknown", {}],
        ["search_memories", {}],
        ["delete_memories", { ids: ["1"] }],
        ["delete_memories", { ids: [] }],
        ["edit_memories", { edits: [{ id: 1 }] }],
        ["create_memories", { memories: [] }],
        ["create_memories", { memories: [{ text: "Bad", date: "2026-02-30" }] }],
        ["create_memories", { memories: [{ text: "Bad", externalId: "x" }] }],
        ["record_metrics", { metrics: [{ metric: "mood", value: "8" }] }],
        ["record_metrics", { metrics: [] }],
        ["record_metrics", { metrics: [{ metric: "mood", value: 1, date: "2026-02-30" }] }],
        ["record_metrics", { metrics: [{ metric: "mood", value: 1, source: "x" }] }],
        ["delete_metrics", { metrics: [{ metric: "mood" }] }],
      ];
      const h = await createTestHarness({
        anthropic: { responses: [toolTurn(calls), "No changes."] },
      });
      try {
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
              index < 3
                ? `unknown tool: ${name}`
                : expect.stringContaining(`invalid input for ${name}`),
          })),
        );
        expect(
          await h.container.db.selectFrom("memories").select(["id", "text"]).execute(),
        ).toEqual([{ id: 1, text: "Keep" }]);
        expect(
          await h.container.db.selectFrom("metrics").select(["metric", "value"]).execute(),
        ).toEqual([{ metric: "mood", value: 5 }]);
      } finally {
        await h.cleanup();
      }
    });

    it("records the last reading and reports duplicate and missing delete targets once", async () => {
      const key = { metric: "mood", date: "2026-01-01" };
      const other = { metric: "energy", date: key.date };
      const h = await createTestHarness({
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
      try {
        await h.container.db.insertInto("memories").values({ id: 1, text: "Forget" }).execute();
        await h.container.metrics.record([{ ...key, value: 4, source: "other" }]);
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "recorded mood 2026-01-01: 7 score",
          },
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
      } finally {
        await h.cleanup();
      }
    });

    it("reports safe database errors and continues with the next write", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([
              ["create_memories", { memories: [{ text: "Lost" }] }],
              ["create_memories", { memories: [{ text: "Kept" }] }],
            ]),
            "Only the second note was saved.",
          ],
        },
      });
      try {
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
            { type: "tool_result", tool_use_id: "tu_2", content: "saved #1: Kept" },
          ],
        });
        expect(await h.container.db.selectFrom("memories").select("text").execute()).toEqual([
          { text: "Kept" },
        ]);
        expect(h.mockApi.sent[0].text).toBe(
          "Only the second note was saved.\n\n_1 change saved, 1 failed_",
        );
      } finally {
        await h.cleanup();
      }
    });

    it("skips messages starting with /", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["should not be called"] },
      });

      try {
        await handleMessage(h.createCtx({ text: "/start" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(0);
        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(0);
      } finally {
        await h.cleanup();
      }
    });

    it("records metrics through a tool call", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([
              ["record_metrics", { metrics: [{ metric: "mood", value: 8, unit: "score" }] }],
            ]),
            "Noted, your mood for today.",
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Feeling great today, 8 out of 10" }), h.deps);

        const rows = await h.container.db.selectFrom("metrics").selectAll().execute();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ metric: "mood", value: 8, unit: "score" });
        expect(rows[0].date).toBe(
          new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }),
        );

        expect(h.mockApi.sent[0].text).toBe("Noted, your mood for today.");
      } finally {
        await h.cleanup();
      }
    });

    it("two tool calls in one response give one ordered user message", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([
              ["create_memories", { memories: [{ text: "Had a good day", date: "2024-06-15" }] }],
              ["record_metrics", { metrics: [{ metric: "mood", value: 9 }] }],
            ]),
            "Understood.",
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Great day today, mood 9/10" }), h.deps);

        expect((await h.container.memory.getAllMemories())._unsafeUnwrap()).toHaveLength(1);
        const metricsRows = await h.container.db.selectFrom("metrics").selectAll().execute();
        expect(metricsRows).toHaveLength(1);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(2);
        const second = h.mockAnthropic.requests[1].messages;
        expect(second.filter((m) => m.role === "user").at(-1)?.content).toMatchObject([
          { type: "tool_result", tool_use_id: "tu_1" },
          { type: "tool_result", tool_use_id: "tu_2" },
        ]);
        expect(second.at(-1)?.role).toBe("user");
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "Understood." }]);
      } finally {
        await h.cleanup();
      }
    });

    it("handles create, edit and delete in one response", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([
              ["create_memories", { memories: [{ text: "New item" }] }],
              ["edit_memories", { edits: [{ id: 1, text: "Updated" }] }],
              ["delete_memories", { ids: [2] }],
            ]),
            "Done!",
          ],
        },
      });

      try {
        await h.container.db
          .insertInto("memories")
          .values([
            { id: 1, text: "Original item", date: null },
            { id: 2, text: "To be deleted", date: null },
          ])
          .execute();

        await handleMessage(h.createCtx({ text: "Update my memories" }), h.deps);

        const remaining = await h.container.db.selectFrom("memories").selectAll().execute();
        expect(remaining.map((m) => m.text).sort()).toEqual(["New item", "Updated"]);
        expect(h.mockApi.sent[0].text).toBe("Done!");
      } finally {
        await h.cleanup();
      }
    });

    it("saves after invalid input is corrected, with no footer", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["create_memories", { memories: [{ text: "" }] }]], undefined, "bad"),
            toolTurn([["create_memories", { memories: [{ text: "Fixed" }] }]], undefined, "good"),
            "Noted.",
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Remember this" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(3);
        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toMatchObject([
          { type: "tool_result", tool_use_id: "bad_1", is_error: true },
        ]);
        const rows = await h.container.db.selectFrom("memories").selectAll().execute();
        expect(rows.map((r) => r.text)).toEqual(["Fixed"]);
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: "Noted." }]);
      } finally {
        await h.cleanup();
      }
    });

    it("db failure gives is_error result, reply with footer, footer not stored", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["create_memories", { memories: [{ text: "Lost" }] }]]),
            "I could not save that, sir.",
          ],
        },
      });
      const deps = {
        ...h.deps,
        memory: {
          ...h.deps.memory,
          createMemories: () => errAsync(appError("db", "disk on fire")),
        },
      };

      try {
        await handleMessage(h.createCtx({ text: "Remember this" }), deps);

        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toMatchObject([
          { type: "tool_result", is_error: true, content: "database error, nothing was saved" },
        ]);
        expect(h.mockApi.sent).toEqual([
          { chatId: "123", text: "I could not save that, sir.\n\n_1 failed_" },
        ]);
        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history.find((m) => m.isBot)?.message).toBe("I could not save that, sir.");
      } finally {
        await h.cleanup();
      }
    });

    it("footer never reaches the model in later turns", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["delete_memories", { ids: [99] }]]),
            "Nothing to delete.",
            "Anything else?",
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Forget item 99" }), h.deps);
        expect(h.mockApi.sent[0].text).toBe("Nothing to delete.\n\n_1 failed_");

        await handleMessage(h.createCtx({ text: "Thanks" }), h.deps);
        const msgs = JSON.stringify(h.mockAnthropic.requests[2].messages);
        expect(msgs).toContain("Nothing to delete.");
        expect(msgs).not.toContain("failed_");
      } finally {
        await h.cleanup();
      }
    });

    it("refusal with tool calls executes nothing", async () => {
      const refusal = makeMessageResponse(
        [makeToolUseBlock("create_memories", { memories: [{ text: "x" }] })],
        { stop_reason: "refusal" },
      );
      const h = await createTestHarness({ anthropic: { responses: [refusal] } });

      try {
        await handleMessage(h.createCtx({ text: "Remember something" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(1);
        expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: REFUSAL_MESSAGE }]);
      } finally {
        await h.cleanup();
      }
    });

    it("max_tokens with tool calls executes nothing", async () => {
      const truncated = makeMessageResponse(
        [makeToolUseBlock("create_memories", { memories: [{ text: "x" }] })],
        { stop_reason: "max_tokens" },
      );
      const h = await createTestHarness({ anthropic: { responses: [truncated] } });

      try {
        await handleMessage(h.createCtx({ text: "Remember something" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(1);
        expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: NO_RESPONSE_MESSAGE }]);
      } finally {
        await h.cleanup();
      }
    });

    it("API failure after a save keeps the row and sends fallback with footer", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["create_memories", { memories: [{ text: "Kept" }] }]]),
            new Error("API down"),
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Remember this" }), h.deps);

        const rows = await h.container.db.selectFrom("memories").selectAll().execute();
        expect(rows.map((r) => r.text)).toEqual(["Kept"]);
        expect(h.mockApi.sent).toEqual([
          { chatId: "123", text: `${NO_RESPONSE_MESSAGE}\n\n_1 change saved_` },
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("caps tool rounds and forces a final call without tool use", async () => {
      const search = (n: number) =>
        toolTurn([["search_memories", { query: "x" }]], undefined, `s${n}`);
      const h = await createTestHarness({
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

      try {
        await handleMessage(h.createCtx({ text: "Find things" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(5);
        expect(h.mockAnthropic.requests[3].tool_choice).toBeUndefined();
        expect(h.mockAnthropic.requests[4].tool_choice).toEqual({ type: "none" });
        expect(h.mockAnthropic.requests[4].tools).toEqual(h.mockAnthropic.requests[0].tools);
        expect(h.mockAnthropic.requests[4].messages).toHaveLength(9);
        expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: NO_RESPONSE_MESSAGE }]);
      } finally {
        await h.cleanup();
      }
    });

    it("finds an omitted memory, edits by returned ID and searches the new text", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["search_memories", { query: "dentist" }]], undefined, "find"),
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

      try {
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
        expect(requests[1].messages.at(-1)?.content).toMatchObject([
          { tool_use_id: "find_1", content: expect.stringContaining("[ID: 7]") },
        ]);
        expect(requests[2].messages.at(-1)).toMatchObject({
          role: "user",
          content: [
            { tool_use_id: "tu_1", content: "updated #7" },
            {
              tool_use_id: "tu_2",
              content: expect.stringContaining("Dentist with Dr Who at noon"),
            },
          ],
        });
        const rows = await h.container.db
          .selectFrom("memories")
          .select(["id", "text", "date"])
          .orderBy("id")
          .execute();
        expect(rows).toEqual([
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
      } finally {
        await h.cleanup();
      }
    });

    it("discards text-only truncation", async () => {
      const h = await createTestHarness({
        anthropic: { responses: [makeMessageResponse("Partial", { stop_reason: "max_tokens" })] },
      });
      try {
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockApi.sent[0].text).toBe(NO_RESPONSE_MESSAGE);
      } finally {
        await h.cleanup();
      }
    });

    it("uses fallback for a blank reply", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["   "] } });
      try {
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockApi.sent[0].text).toBe(NO_RESPONSE_MESSAGE);
      } finally {
        await h.cleanup();
      }
    });

    it("discards pre-tool text after a failed write and empty reply", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["delete_memories", { ids: [99] }]], "Deleted."),
            makeMessageResponse([]),
          ],
        },
      });
      try {
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockApi.sent[0].text).toBe(`${NO_RESPONSE_MESSAGE}\n\n_1 failed_`);
      } finally {
        await h.cleanup();
      }
    });

    it("does not repeat a premature save claim when a duplicate is skipped", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["create_memories", { memories: [{ text: "Tea" }] }]], "I saved a new note"),
            makeMessageResponse([]),
          ],
        },
      });
      try {
        await h.container.db
          .insertInto("memories")
          .values({ text: "Tea", source: "telegram" })
          .execute();
        await handleMessage(h.createCtx({ text: "I like tea" }), h.deps);
        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "already stored, not saved again: Tea",
          },
        ]);
        expect(h.mockApi.sent).toEqual([{ chatId: "123", text: NO_RESPONSE_MESSAGE }]);
        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history.map((m) => m.message)).toEqual(["I like tea", NO_RESPONSE_MESSAGE]);
      } finally {
        await h.cleanup();
      }
    });

    it("keeps failed writes in the count after a later success on another target", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["delete_memories", { ids: [99] }]], undefined, "miss"),
            toolTurn([["delete_memories", { ids: [1] }]], undefined, "hit"),
            "One removed.",
          ],
        },
      });
      try {
        await h.container.db.insertInto("memories").values({ id: 1, text: "Forget" }).execute();
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
          { type: "tool_result", tool_use_id: "miss_1", is_error: true, content: "not found: #99" },
        ]);
        expect(h.mockApi.sent[0].text).toBe("One removed.\n\n_1 change saved, 1 failed_");
        expect(await h.container.db.selectFrom("memories").selectAll().execute()).toEqual([]);
      } finally {
        await h.cleanup();
      }
    });

    it("reports search errors to Claude without counting a failed write", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [toolTurn([["search_memories", { query: "tea" }]]), "Could not search."],
        },
      });
      try {
        const memory = {
          ...h.deps.memory,
          searchMemories: () => errAsync(appError("db", "private details")),
        };
        await handleMessage(h.createCtx(), { ...h.deps, memory });
        expect(h.mockAnthropic.requests[1].messages.at(-1)?.content).toEqual([
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            is_error: true,
            content: "database error, search failed",
          },
        ]);
        expect(h.mockApi.sent[0].text).toBe("Could not search.");
      } finally {
        await h.cleanup();
      }
    });

    it("counts only effective saves in debug mode", async () => {
      const h = await createTestHarness({
        config: { LOG_LEVEL: "debug" },
        anthropic: {
          responses: [
            toolTurn([
              [
                "create_memories",
                { memories: [{ text: "Tea" }, { text: "Tea" }, { text: "Honey" }] },
              ],
            ]),
            "Noted.",
          ],
        },
      });
      try {
        await handleMessage(h.createCtx(), h.deps);
        expect(h.mockApi.sent[0].text).toBe("Noted.\n\n_2 changes saved_");
      } finally {
        await h.cleanup();
      }
    });

    it("shows the footer when a save is followed by an empty reply", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["create_memories", { memories: [{ text: "Tea" }] }]]),
            makeMessageResponse([]),
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "I like tea" }), h.deps);

        expect(h.mockApi.sent).toEqual([
          { chatId: "123", text: `${NO_RESPONSE_MESSAGE}\n\n_1 change saved_` },
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("sends identical system prompt and tools on every call", async () => {
      const h = await createTestHarness({
        anthropic: {
          responses: [
            toolTurn([["search_memories", { query: "x" }]]),
            toolTurn([["search_memories", { query: "y" }]], undefined, "tu2"),
            "Nothing found.",
          ],
        },
      });

      try {
        await handleMessage(h.createCtx({ text: "Look" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(3);
        expect([h.mockAnthropic.requests[1].system, h.mockAnthropic.requests[2].system]).toEqual([
          h.mockAnthropic.requests[0].system,
          h.mockAnthropic.requests[0].system,
        ]);
        expect([h.mockAnthropic.requests[1].tools, h.mockAnthropic.requests[2].tools]).toEqual([
          h.mockAnthropic.requests[0].tools,
          h.mockAnthropic.requests[0].tools,
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("builds conversation context from chat history", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Continuing our conversation."] },
      });

      try {
        await h.container.messages.storeChatMessage({
          chatId: "123",
          senderId: "456",
          senderName: "TestUser",
          message: "Hello there",
          isBot: false,
        });
        await h.container.messages.storeChatMessage({
          chatId: "123",
          senderId: "bot",
          senderName: "Noelle",
          message: "Good day!",
          isBot: true,
        });

        await handleMessage(h.createCtx({ text: "What did I say earlier?" }), h.deps);

        expect(h.mockAnthropic.requests[0].messages).toEqual([
          { role: "user", content: "TestUser says: Hello there" },
          { role: "assistant", content: "Good day!" },
          { role: "user", content: "TestUser says: What did I say earlier?" },
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("includes memories in system prompt", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["I see you have a meeting scheduled."] },
      });

      try {
        await h.container.db
          .insertInto("memories")
          .values([
            { text: "Meeting with Bob at 3pm", date: "2024-01-15" },
            { text: "User prefers formal language", date: null },
          ])
          .execute();

        await handleMessage(h.createCtx({ text: "What do I have scheduled?" }), h.deps);

        const systemPrompt = h.mockAnthropic.requests[0].system;
        expect(systemPrompt).toContain("Meeting with Bob");
        expect(systemPrompt).toContain("formal language");
      } finally {
        await h.cleanup();
      }
    });

    it("includes top metrics in system prompt when metrics exist", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Hello!"] },
      });

      try {
        await h.container.metrics.record([
          { date: "2024-06-10", metric: "mood", value: 8, unit: "score", source: "telegram" },
          { date: "2024-06-11", metric: "mood", value: 7, unit: "score", source: "telegram" },
          { date: "2024-06-10", metric: "energy", value: 6, unit: "score", source: "telegram" },
        ]);

        await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

        const systemPrompt = h.mockAnthropic.requests[0].system as string;
        expect(systemPrompt).toContain("mood (2 entries)");
        expect(systemPrompt).toContain("energy (1 entries)");
      } finally {
        await h.cleanup();
      }
    });

    it("shows fallback when no metrics exist", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Hello!"] },
      });

      try {
        await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

        const systemPrompt = h.mockAnthropic.requests[0].system as string;
        expect(systemPrompt).not.toContain("Existing tracked metrics");
        expect(systemPrompt).toContain("No metrics tracked yet");
      } finally {
        await h.cleanup();
      }
    });
  });

  describe("error handling", () => {
    it("waits for a pending error reply and its history write", async () => {
      const h = await createTestHarness({ anthropic: { failWith: new Error("offline") } });
      const started = Promise.withResolvers<void>();
      const delivery = Promise.withResolvers<{ message_id: number }>();
      h.mockApi.sendMessage.mockImplementationOnce(() => {
        started.resolve();
        return delivery.promise;
      });

      const handling = handleMessage(h.createCtx(), h.deps);
      try {
        await started.promise;
        await new Promise((resolve) => setImmediate(resolve));
        expect(Bun.peek.status(handling)).toBe("pending");
        delivery.resolve({ message_id: 1 });
        await handling;
        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history.map((m) => m.message)).toEqual([
          "Hello",
          h.mockApi.sendMessage.mock.calls[0][1],
        ]);
      } finally {
        delivery.resolve({ message_id: 1 });
        await handling;
        await h.cleanup();
      }
    });

    it("retries only delivery and preserves the one source for both writes", async () => {
      const h = await createTestHarness({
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
      try {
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
        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history.map((m) => m.message)).toEqual(["Hello", "Noted."]);
      } finally {
        await h.cleanup();
      }
    });

    it("handles LLM failure gracefully", async () => {
      const h = await createTestHarness({
        anthropic: { failWith: new Error("API connection failed") },
      });

      try {
        await handleMessage(h.createCtx({ text: "Hello" }), h.deps);

        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(1);
        expect(h.mockApi.sent[0].text).toContain("difficulty processing");
      } finally {
        await h.cleanup();
      }
    });

    it("handles DB failure gracefully", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["test"] },
      });

      try {
        await h.container.db.destroy();
        await handleMessage(h.createCtx({ text: "Hello" }), h.deps);

        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(1);
        expect(h.mockApi.sent[0].text).toContain("trouble accessing");
      } finally {
        // already destroyed
      }
    });

    it("handles Telegram API failure gracefully", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Here is my response."] },
        telegram: { failWith: new Error("Telegram API unavailable") },
      });

      try {
        await handleMessage(h.createCtx({ text: "Hello" }), h.deps);

        // withRetry attempts 3x for response, then error handler retries delivery 3x
        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(6);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe("handleStartCommand", () => {
    it("sends welcome message and stores in history", async () => {
      const h = await createTestHarness({
        anthropic: { responses: [] },
      });

      try {
        await handleStartCommand(
          h.createCtx({ text: "/start" }) as unknown as CommandContext<Context>,
          h.deps,
        );

        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(1);
        expect(h.mockApi.sent[0].text).toContain("Good day");
        expect(h.mockApi.sent[0].text).toContain("Noelle");

        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ isBot: true });
      } finally {
        await h.cleanup();
      }
    });
  });

  describe("handleHelpCommand", () => {
    it("sends help message with available commands", async () => {
      const h = await createTestHarness({
        anthropic: { responses: [] },
      });

      try {
        await handleHelpCommand(
          h.createCtx({ text: "/help" }) as unknown as CommandContext<Context>,
          h.deps,
        );

        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(1);
        expect(h.mockApi.sent[0].text).toContain("personal assistant");
        expect(h.mockApi.sent[0].text).toContain("/start");
        expect(h.mockApi.sent[0].text).toContain("/help");
      } finally {
        await h.cleanup();
      }
    });
  });

  describe("message chunking", () => {
    it("splits long responses into multiple messages under 4000 chars each", async () => {
      const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}: ${"x".repeat(50)}`);
      const longResponse = lines.join("\n");
      const h = await createTestHarness({
        anthropic: { responses: [longResponse] },
      });

      try {
        await handleMessage(h.createCtx({ text: "Give me a long response" }), h.deps);

        expect(h.mockApi.sent.length).toBeGreaterThan(1);
        h.mockApi.sent.forEach((msg) => {
          expect(msg.text.length).toBeLessThanOrEqual(4000);
        });
        const combined = h.mockApi.sent.map((m) => m.text).join("\n");
        expect(combined).toContain("Line 1:");
        expect(combined).toContain("Line 100:");
      } finally {
        await h.cleanup();
      }
    });
  });

  describe("edge cases", () => {
    it("handles empty message text", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["I didn't catch that."] },
      });

      try {
        await handleMessage(h.createCtx({ text: "" }), h.deps);

        expect(h.mockAnthropic.streamSpy).toHaveBeenCalledTimes(0);
        expect(h.mockApi.sendMessage).toHaveBeenCalledTimes(1);
        expect(h.mockApi.sent[0].text).toContain("misunderstood");

        const history = (
          await h.container.messages.getChatHistory({ chatId: "123" })
        )._unsafeUnwrap();
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ isBot: true });
        expect(history[0].message).toContain("misunderstood");
      } finally {
        await h.cleanup();
      }
    });

    it("adds intake prompt when fewer than 25 memories", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Hello!"] },
      });

      try {
        await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

        const systemPrompt = h.mockAnthropic.requests[0].system;
        expect(systemPrompt).toContain("intake");
      } finally {
        await h.cleanup();
      }
    });

    it("omits intake prompt when omitted memories bring the total to 25", async () => {
      const h = await createTestHarness({ anthropic: { responses: ["Hello!"] } });

      try {
        await h.container.plugins.setConfig("telegram", {
          ...configSchema.parse({}),
          memoryInlineThreshold: 1,
          memoryRecentUndated: 0,
        });
        await h.container.db
          .insertInto("memories")
          .values(Array.from({ length: 25 }, (_, i) => ({ text: `Memory ${i}`, date: null })))
          .execute();

        await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

        const system = h.mockAnthropic.requests[0].system as string;
        expect(system).toContain("Stored but not listed here: 25");
        expect(system).toContain("Use search_memories for recall even when nothing needs saving.");
        expect(system.toLowerCase()).not.toContain("intake interview");
      } finally {
        await h.cleanup();
      }
    });

    it("omits intake prompt when 25+ memories exist", async () => {
      const h = await createTestHarness({
        anthropic: { responses: ["Hello!"] },
      });

      try {
        const memories = Array.from({ length: 25 }, (_, i) => ({
          text: `Memory ${i}`,
          date: null,
        }));
        await h.container.db.insertInto("memories").values(memories).execute();

        await handleMessage(h.createCtx({ text: "Hi" }), h.deps);

        const systemPrompt = h.mockAnthropic.requests[0].system as string;
        expect(systemPrompt.toLowerCase()).not.toContain("intake interview");
      } finally {
        await h.cleanup();
      }
    });
  });
});
