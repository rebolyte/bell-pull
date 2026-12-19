import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { AppConfig } from "../../services/config.ts";
import type { Database } from "../../services/database.ts";
import { useHarness } from "../../utils/harness.ts";
import type { PluginConfig } from "../plugins/index.ts";
import { makeMemoryDomain, type MemoryDomain } from "./index.ts";
import type { Memory } from "./schema.ts";

const makeMemory = (overrides: Partial<Memory>): Memory => ({
  id: 1,
  text: "test",
  date: null,
  source: null,
  tags: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  lastModified: "2024-01-01T00:00:00.000Z",
  sourcePluginId: null,
  externalId: null,
  original: null,
  ...overrides,
});

describe("Memory Domain", () => {
  describe("prompt formatting", () => {
    const { formatMemoriesForPrompt } = makeMemoryDomain({
      config: {} as AppConfig,
      db: {} as Database,
      log: silentLogger,
    });

    it("lists IDs, dates and tags, and falls back when empty", () => {
      const dated = makeMemory({
        id: 1,
        text: "Buy milk",
        date: new Date("2024-01-15"),
        tags: ["a", "b"],
      });
      const general = makeMemory({ id: 2, text: "Likes tea" });

      expect(formatMemoriesForPrompt([dated, general])).toBe(
        [
          "Dated memories:",
          "- 2024-01-15 [ID: 1] - Buy milk [tags: a, b]",
          "",
          "General memories:",
          "- [ID: 2] - Likes tea",
        ].join("\n"),
      );
      expect(formatMemoriesForPrompt([])).toBe("No stored memories are available.");
    });
  });

  describe("database operations", () => {
    const harness = useHarness();
    const pluginConfig = { pluginName: "test-plugin", id: 1 } as PluginConfig;
    let memory: MemoryDomain;

    beforeAll(async () => {
      await harness.setup();
    });

    beforeEach(async () => {
      await harness.reset();
      memory = makeMemoryDomain({ config: {} as AppConfig, db: harness.db, log: silentLogger });
    });

    afterAll(async () => {
      await harness.teardown();
    });

    const rows = () =>
      harness.db
        .selectFrom("memories")
        .select(["id", "text", "date", "source", "tags"])
        .orderBy("id")
        .execute();

    it("getRelevantMemories buckets by day and keeps only the week around today", async () => {
      const today = DateTime.fromISO("2024-06-15", { zone: "utc" });
      await harness.db
        .insertInto("memories")
        .values([
          { text: "Today", date: "2024-06-15" },
          { text: "Tomorrow", date: "2024-06-16" },
          { text: "Three days ago", date: "2024-06-12" },
          { text: "Too old", date: "2024-06-05" },
          { text: "Undated", date: null },
        ])
        .execute();

      const result = (await memory.getRelevantMemories(today))._unsafeUnwrap();

      expect(result.today.map((m) => m.text)).toEqual(["Today"]);
      expect(result.nextWeek.map((m) => m.text)).toEqual(["Tomorrow"]);
      expect(result.lastWeek.map((m) => m.text)).toEqual(["Three days ago"]);
      expect(result.general.map((m) => m.text)).toEqual(["Undated"]);
    });

    describe("createMemories", () => {
      it("saves new rows and skips stored and repeated ones, whatever shares their text", async () => {
        await memory.createMemories(
          [
            { text: "old" },
            { text: "old dated", date: "2024-06-15" },
            { text: "Same", date: "2024-06-16" },
          ],
          pluginConfig,
        );
        const inputs = [
          { text: "old" },
          { text: "new" },
          { text: "new", tags: ["again"] },
          { text: "old dated", date: "2024-06-15" },
          { text: "new dated", date: "2024-06-17" },
          { text: "new dated", date: "2024-06-17" },
          { text: "Same", date: "2024-06-16", externalId: "x-1", original: "event" },
          { text: "Same", date: "2024-06-16" },
        ];

        const saved = (await memory.createMemories(inputs, pluginConfig))._unsafeUnwrap();

        expect(saved.map(({ text, date }) => ({ text, date }))).toEqual([
          { text: "new", date: null },
          { text: "new dated", date: "2024-06-17" },
          { text: "Same", date: "2024-06-16" },
        ]);
        expect(
          await harness.db
            .selectFrom("memories")
            .select(["source", "sourcePluginId", "original"])
            .where("externalId", "=", "x-1")
            .execute(),
        ).toEqual([{ source: "test-plugin", sourcePluginId: 1, original: "event" }]);
      });

      it("treats a missing source as its own key, apart from named sources and dates", async () => {
        const undated = { text: "likes oat milk" };
        const dated = { text: "Dentist", date: "2024-06-15" };
        await memory.createMemories([undated, dated]);

        const repeat = (await memory.createMemories([undated, dated]))._unsafeUnwrap();
        const named = (await memory.createMemories([undated, dated], pluginConfig))._unsafeUnwrap();
        const other = (
          await memory.createMemories([undated], { pluginName: "other", id: 2 } as PluginConfig)
        )._unsafeUnwrap();
        const sameTextDated = (
          await memory.createMemories([{ ...undated, date: "2024-06-15" }])
        )._unsafeUnwrap();

        expect(repeat).toEqual([]);
        expect(named).toHaveLength(2);
        expect(other).toHaveLength(1);
        expect(sameTextDated).toHaveLength(1);
        expect(await rows()).toHaveLength(6);
      });

      it("saves once when the same undated memory is created concurrently", async () => {
        const item = { text: "likes oat milk" };
        const create = () => memory.createMemories([item], pluginConfig);

        const results = (await Promise.all([create(), create()])).map((r) => r._unsafeUnwrap());

        const stored = await harness.db
          .selectFrom("memories")
          .select(["id", "date", "text"])
          .execute();
        expect(stored).toHaveLength(1);
        expect(results.flat()).toEqual(stored);
      });

      it("updates text, date and tags in place when the external ID matches", async () => {
        const first = (
          await memory.createMemories(
            [{ text: "Standup 9", date: "2024-06-15", externalId: "gcal-1", tags: ["a"] }],
            pluginConfig,
          )
        )._unsafeUnwrap();

        const second = (
          await memory.createMemories(
            [{ text: "Standup 10", date: "2024-06-16", externalId: "gcal-1", tags: ["b"] }],
            pluginConfig,
          )
        )._unsafeUnwrap();

        expect(second).toEqual([{ id: first[0].id, text: "Standup 10", date: "2024-06-16" }]);
        expect(await rows()).toEqual([
          {
            id: first[0].id,
            text: "Standup 10",
            date: "2024-06-16",
            source: "test-plugin",
            tags: '["b"]',
          },
        ]);
      });
    });

    it("editMemory changes only the given fields, and tells a missing row from a conflict", async () => {
      await harness.db
        .insertInto("memories")
        .values([
          { id: 1, text: "One", date: "2024-06-15", source: "s" },
          { id: 2, text: "Two", date: "2024-06-15", source: "s" },
        ])
        .execute();

      expect((await memory.editMemory({ id: 99, text: "Ghost" }))._unsafeUnwrap()).toBe(false);
      expect((await memory.editMemory({ id: 1, text: "Two" }))._unsafeUnwrapErr().type).toBe("db");
      expect((await memory.editMemory({ id: 1, date: null }))._unsafeUnwrap()).toBe(true);
      expect((await memory.editMemory({ id: 2, text: "Edited" }))._unsafeUnwrap()).toBe(true);

      expect((await rows()).map(({ id, text, date }) => ({ id, text, date }))).toEqual([
        { id: 1, text: "One", date: null },
        { id: 2, text: "Edited", date: "2024-06-15" },
      ]);
    });
  });
});
