import { afterAll, beforeAll, beforeEach, describe, it } from "bun:test";
import { expect } from "bun:test";
import { useHarness } from "../../utils/harness.ts";
import type { AppConfig } from "../../services/config.ts";
import { makeMemoryDomain, MemoryDomain } from "./index.ts";
import type { CategorizedMemories, Memory } from "./schema.ts";
import { DateTime } from "luxon";
import type { Database } from "../../services/database.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { PluginConfig } from "../plugins/index.ts";

describe("Memory Domain", () => {
  describe("formatMemoriesForPrompt", () => {
    it("should format dated and undated memories correctly", () => {
      const { formatMemoriesForPrompt } = makeMemoryDomain({
        config: {} as AppConfig,
        db: {} as Database,
        log: silentLogger,
      });

      const memories: Memory[] = [
        {
          id: 1,
          text: "Dated memory",
          date: new Date("2023-10-27T00:00:00.000Z"),
          source: null,
          tags: null,
          createdAt: "2023-10-27T00:00:00.000Z",
          lastModified: "2023-10-27T00:00:00.000Z",
          sourcePluginId: null,
          externalId: null,
          original: null,
        },
        {
          id: 2,
          text: "Undated memory",
          date: null,
          source: null,
          tags: null,
          createdAt: "2023-10-27T00:00:00.000Z",
          lastModified: "2023-10-27T00:00:00.000Z",
          sourcePluginId: null,
          externalId: null,
          original: null,
        },
      ];

      const result = formatMemoriesForPrompt(memories);

      expect(result).toContain("Dated memories:");
      expect(result).toContain("2023-10-27 [ID: 1] - Dated memory");
      expect(result).toContain("General memories:");
      expect(result).toContain("[ID: 2] - Undated memory");
    });

    it("should include tags in brackets", () => {
      const { formatMemoriesForPrompt } = makeMemoryDomain({
        config: {} as AppConfig,
        db: {} as Database,
        log: silentLogger,
      });

      const memories: Memory[] = [
        {
          id: 1,
          text: "To do: Buy milk",
          date: new Date("2024-01-15T00:00:00.000Z"),
          source: null,
          tags: ["groceries"],
          createdAt: "2024-01-15T00:00:00.000Z",
          lastModified: "2024-01-15T00:00:00.000Z",
          sourcePluginId: null,
          externalId: null,
          original: null,
        },
        {
          id: 2,
          text: "To do: Fix bug",
          date: null,
          source: null,
          tags: ["Work", "urgent"],
          createdAt: "2024-01-15T00:00:00.000Z",
          lastModified: "2024-01-15T00:00:00.000Z",
          sourcePluginId: null,
          externalId: null,
          original: null,
        },
      ];

      const result = formatMemoriesForPrompt(memories);
      expect(result).toContain("To do: Buy milk [tags: groceries]");
      expect(result).toContain("To do: Fix bug [tags: Work, urgent]");
    });

    it("should return fallback message when no memories", () => {
      const { formatMemoriesForPrompt } = makeMemoryDomain({
        config: {} as AppConfig,
        db: {} as Database,
        log: silentLogger,
      });
      expect(formatMemoriesForPrompt([])).toBe("No stored memories are available.");
    });
  });

  describe("formatCategorizedMemoriesForPrompt", () => {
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

    const { formatCategorizedMemoriesForPrompt } = makeMemoryDomain({
      config: {} as AppConfig,
      db: {} as Database,
      log: silentLogger,
    });

    it("should format all categories", () => {
      const categorized: CategorizedMemories = {
        today: [makeMemory({ id: 1, text: "Today thing", date: new Date("2024-06-15") })],
        lastWeek: [makeMemory({ id: 2, text: "Watched: Film", date: new Date("2024-06-12") })],
        nextWeek: [makeMemory({ id: 3, text: "Dentist", date: new Date("2024-06-18") })],
        general: [makeMemory({ id: 4, text: "Likes tea" })],
      };

      const result = formatCategorizedMemoriesForPrompt(categorized);

      expect(result).toContain("Today:");
      expect(result).toContain("Today thing");
      expect(result).toContain("Recent (past week):");
      expect(result).toContain("Watched: Film");
      expect(result).toContain("Upcoming (next week):");
      expect(result).toContain("Dentist");
      expect(result).toContain("General background:");
      expect(result).toContain("Likes tea");
    });

    it("should omit empty categories", () => {
      const categorized: CategorizedMemories = {
        today: [],
        lastWeek: [],
        nextWeek: [makeMemory({ id: 1, text: "Dentist", date: new Date("2024-06-18") })],
        general: [makeMemory({ id: 2, text: "Likes tea" })],
      };

      const result = formatCategorizedMemoriesForPrompt(categorized);

      expect(result).not.toContain("Today:");
      expect(result).not.toContain("Recent (past week):");
      expect(result).toContain("Upcoming (next week):");
      expect(result).toContain("General background:");
    });

    it("should return fallback when all categories empty", () => {
      const categorized: CategorizedMemories = {
        today: [],
        lastWeek: [],
        nextWeek: [],
        general: [],
      };

      expect(formatCategorizedMemoriesForPrompt(categorized)).toBe(
        "No stored memories are available.",
      );
    });
  });

  describe("database operations", () => {
    const harness = useHarness();
    let memoryDomain: MemoryDomain;

    beforeAll(async () => {
      await harness.setup();
    });

    beforeEach(async () => {
      await harness.reset();
      memoryDomain = makeMemoryDomain({
        config: {} as AppConfig,
        db: harness.db,
        log: silentLogger,
      });
    });

    afterAll(async () => {
      await harness.teardown();
    });

    describe("getAllMemories", () => {
      it("should return dated memories within range and all undated", async () => {
        await harness.db
          .insertInto("memories")
          .values([
            { text: "Old memory", date: "2023-01-01" },
            { text: "Future memory", date: "2023-12-31" },
            { text: "Undated", date: null },
          ])
          .execute();

        const result = await memoryDomain.getAllMemories({
          includeDate: true,
          startDate: "2023-01-01",
        });
        const memories = result._unsafeUnwrap();
        const texts = memories.map((m) => m.text);

        expect(texts.join(",")).toContain("Old memory");
        expect(texts.join(",")).toContain("Undated");
        expect(texts.includes("Future memory")).toBe(false);
      });
    });

    describe("getRelevantMemories", () => {
      it("should categorize memories into today, lastWeek, nextWeek, general", async () => {
        const today = DateTime.fromISO("2024-06-15", { zone: "utc" }).startOf("day");
        const todayStr = today.toFormat("yyyy-MM-dd");
        const tomorrowStr = today.plus({ days: 1 }).toFormat("yyyy-MM-dd");
        const threeDaysAgoStr = today.minus({ days: 3 }).toFormat("yyyy-MM-dd");

        await harness.db
          .insertInto("memories")
          .values([
            { text: "Today memory", date: todayStr },
            { text: "Tomorrow memory", date: tomorrowStr },
            { text: "Past memory", date: threeDaysAgoStr },
            { text: "Undated", date: null },
          ])
          .execute();

        const result = await memoryDomain.getRelevantMemories(today);
        const categorized = result._unsafeUnwrap();

        expect(categorized.today.map((m) => m.text)).toEqual(["Today memory"]);
        expect(categorized.nextWeek.map((m) => m.text)).toEqual(["Tomorrow memory"]);
        expect(categorized.lastWeek.map((m) => m.text)).toEqual(["Past memory"]);
        expect(categorized.general.map((m) => m.text)).toEqual(["Undated"]);
      });

      it("should exclude memories older than 7 days", async () => {
        const today = DateTime.fromISO("2024-06-15", { zone: "utc" }).startOf("day");
        const oldStr = today.minus({ days: 10 }).toFormat("yyyy-MM-dd");

        await harness.db
          .insertInto("memories")
          .values([{ text: "Old memory", date: oldStr }])
          .execute();

        const result = await memoryDomain.getRelevantMemories(today);
        const categorized = result._unsafeUnwrap();

        expect(categorized.lastWeek).toHaveLength(0);
        expect(categorized.today).toHaveLength(0);
        expect(categorized.nextWeek).toHaveLength(0);
      });

      it("should always include all undated memories", async () => {
        const today = DateTime.fromISO("2024-06-15", { zone: "utc" }).startOf("day");

        await harness.db
          .insertInto("memories")
          .values([
            { text: "Background 1", date: null },
            { text: "Background 2", date: null },
          ])
          .execute();

        const result = await memoryDomain.getRelevantMemories(today);
        const categorized = result._unsafeUnwrap();

        expect(categorized.general.map((m) => m.text)).toEqual(["Background 1", "Background 2"]);
      });
    });

    describe("createMemories", () => {
      const pluginConfig = { pluginName: "test-plugin", id: 1 } as PluginConfig;

      it("returns ids of created memories", async () => {
        const result = (
          await memoryDomain.createMemories([{ date: "2024-06-15", text: "A" }, { text: "B" }])
        )._unsafeUnwrap();

        expect(result.skipped).toEqual([]);
        expect(result.saved.map((m) => m.text).sort()).toEqual(["A", "B"]);
        const rows = await harness.db.selectFrom("memories").select(["id", "text"]).execute();
        expect(result.saved.map((m) => m.id).sort()).toEqual(rows.map((r) => r.id).sort());
        expect(result.saved.find((m) => m.text === "A")?.date).toBe("2024-06-15");
      });

      it("skips duplicate dated memory", async () => {
        const memory = { date: "2024-06-15", text: "Weather: Sunny" };
        await memoryDomain.createMemories([memory], pluginConfig);
        const second = (await memoryDomain.createMemories([memory], pluginConfig))._unsafeUnwrap();

        expect(second.saved).toEqual([]);
        expect(second.skipped).toEqual([memory]);
      });

      it("reports mixed new and duplicate", async () => {
        const dup = { date: "2024-06-15", text: "Weather: Sunny" };
        await memoryDomain.createMemories([dup], pluginConfig);
        const result = (
          await memoryDomain.createMemories(
            [dup, { date: "2024-06-16", text: "Rain" }],
            pluginConfig,
          )
        )._unsafeUnwrap();

        expect(result.saved.map((m) => m.text)).toEqual(["Rain"]);
        expect(result.skipped).toEqual([dup]);
      });

      it("counts externalId upsert as saved with same id", async () => {
        const memory = { date: "2024-06-15", text: "Standup", externalId: "gcal-1" };
        const first = (await memoryDomain.createMemories([memory], pluginConfig))._unsafeUnwrap();
        const second = (
          await memoryDomain.createMemories([{ ...memory, text: "Standup 2" }], pluginConfig)
        )._unsafeUnwrap();

        expect(second.skipped).toEqual([]);
        expect(second.saved).toHaveLength(1);
        expect(second.saved[0].id).toBe(first.saved[0].id);
        expect(second.saved[0].text).toBe("Standup 2");
      });

      it("updates text and date when externalId matches", async () => {
        const base = { text: "Calendar: Standup (9:00 AM)", externalId: "gcal-abc123" };
        await memoryDomain.createMemories([{ ...base, date: "2024-06-15" }], pluginConfig);
        await memoryDomain.createMemories(
          [{ date: "2024-06-16", text: "Calendar: Standup (10:00 AM)", externalId: "gcal-abc123" }],
          pluginConfig,
        );

        const all = (await memoryDomain.getAllMemories())._unsafeUnwrap();
        expect(all).toHaveLength(1);
        expect(all[0].text).toBe("Calendar: Standup (10:00 AM)");
        expect(all[0].date).toEqual(new Date("2024-06-16"));
      });

      it("updates tags when externalId matches", async () => {
        const memory = { date: "2024-06-15", text: "To do: Buy milk", externalId: "tt-001" };
        await memoryDomain.createMemories([{ ...memory, tags: ["groceries"] }], pluginConfig);
        await memoryDomain.createMemories([{ ...memory, tags: ["shopping"] }], pluginConfig);

        const all = (await memoryDomain.getAllMemories())._unsafeUnwrap();
        expect(all).toHaveLength(1);
        expect(all[0].tags).toEqual(["shopping"]);
      });

      it("skips no-externalId duplicate even when externalId row shares date and text", async () => {
        const plain = { date: "2024-06-15", text: "Same" };
        await memoryDomain.createMemories([plain], pluginConfig);
        const result = (
          await memoryDomain.createMemories([{ ...plain, externalId: "x-1" }, plain], pluginConfig)
        )._unsafeUnwrap();

        expect(result.saved).toHaveLength(1);
        expect(result.skipped).toEqual([plain]);
      });

      it("concurrent undated creates save once and report one skip", async () => {
        const memory = { text: "likes oat milk" };
        const create = () => memoryDomain.createMemories([memory], pluginConfig);
        const results = (await Promise.all([create(), create()])).map((r) => r._unsafeUnwrap());
        const rows = await harness.db
          .selectFrom("memories")
          .select(["id", "date", "text"])
          .execute();
        expect(rows).toHaveLength(1);
        expect(results.flatMap((r) => r.saved)).toEqual(rows);
        expect(results.flatMap((r) => r.skipped)).toEqual([memory]);
      });

      it("skips repeated undated memory for same source", async () => {
        const memory = { text: "likes oat milk" };
        await memoryDomain.createMemories([memory], pluginConfig);
        const second = (await memoryDomain.createMemories([memory], pluginConfig))._unsafeUnwrap();

        expect(second.saved).toEqual([]);
        expect(second.skipped).toEqual([memory]);
        const rows = await harness.db.selectFrom("memories").selectAll().execute();
        expect(rows).toHaveLength(1);
      });

      it("skips repeated undated memory with null source", async () => {
        const memory = { text: "likes oat milk" };
        await memoryDomain.createMemories([memory]);
        const second = (await memoryDomain.createMemories([memory]))._unsafeUnwrap();

        expect(second.saved).toEqual([]);
        expect(second.skipped).toEqual([memory]);
      });

      it("skips repeated dated memory with null source", async () => {
        const memory = { text: "Dentist", date: "2024-06-15" };
        await memoryDomain.createMemories([memory]);
        const second = (await memoryDomain.createMemories([memory]))._unsafeUnwrap();

        expect(second.saved).toEqual([]);
        expect(second.skipped).toEqual([memory]);
        const rows = await harness.db.selectFrom("memories").selectAll().execute();
        expect(rows).toHaveLength(1);
      });

      it("saves undated memory with same text from a different source", async () => {
        const memory = { text: "likes oat milk" };
        await memoryDomain.createMemories([memory], pluginConfig);
        const other = (await memoryDomain.createMemories([memory]))._unsafeUnwrap();
        const other2 = (
          await memoryDomain.createMemories([memory], {
            pluginName: "other",
            id: 2,
          } as PluginConfig)
        )._unsafeUnwrap();

        expect(other.saved).toHaveLength(1);
        expect(other2.saved).toHaveLength(1);
      });

      it("saves undated memory when only a dated one has the same text", async () => {
        await memoryDomain.createMemories([{ text: "Same", date: "2024-06-15" }], pluginConfig);
        const result = (
          await memoryDomain.createMemories([{ text: "Same" }], pluginConfig)
        )._unsafeUnwrap();

        expect(result.saved).toHaveLength(1);
      });

      it("keeps the first ordinary memory and separate imported data for the same text", async () => {
        const memory = { text: "likes oat milk", tags: ["home"] };
        const repeat = { ...memory, tags: ["work"] };
        const imported = { ...memory, externalId: "event", original: "event data" };
        const result = (
          await memoryDomain.createMemories([memory, imported, repeat], pluginConfig)
        )._unsafeUnwrap();

        expect(result.saved).toHaveLength(2);
        expect(result.skipped).toEqual([repeat]);
        const rows = await harness.db
          .selectFrom("memories")
          .select(["tags", "source", "sourcePluginId", "original"])
          .orderBy("id")
          .execute();
        expect(rows).toEqual([
          { tags: '["home"]', source: "test-plugin", sourcePluginId: 1, original: null },
          { tags: '["home"]', source: "test-plugin", sourcePluginId: 1, original: "event data" },
        ]);
      });

      it("inserts in-batch dated repeat once and reports the repeat", async () => {
        const memory = { text: "Dentist", date: "2024-06-15" };
        const result = (
          await memoryDomain.createMemories([memory, memory], pluginConfig)
        )._unsafeUnwrap();

        expect(result.saved).toHaveLength(1);
        expect(result.skipped).toEqual([memory]);
      });

      it("saved + skipped equals input length", async () => {
        await memoryDomain.createMemories(
          [{ text: "old" }, { text: "old dated", date: "2024-06-15" }],
          pluginConfig,
        );
        const inputs = [
          { text: "old" },
          { text: "old" },
          { text: "new" },
          { text: "new" },
          { text: "old dated", date: "2024-06-15" },
          { text: "new dated", date: "2024-06-16" },
          { text: "new dated", date: "2024-06-16" },
          { text: "ext", externalId: "e-1" },
        ];
        const result = (await memoryDomain.createMemories(inputs, pluginConfig))._unsafeUnwrap();

        expect(result.saved.length + result.skipped.length).toBe(inputs.length);
        expect(result.saved).toHaveLength(3);
      });

      it("returns empty result for empty input", async () => {
        const result = await memoryDomain.createMemories([]);
        expect(result._unsafeUnwrap()).toEqual({ saved: [], skipped: [] });
      });
    });

    describe("editMemories", () => {
      const seed = async () => {
        await harness.db
          .insertInto("memories")
          .values([
            { id: 1, text: "One", date: "2024-06-15" },
            { id: 2, text: "Two", date: "2024-06-15" },
            { id: 3, text: "Three", date: "2024-06-16" },
          ])
          .execute();
      };

      it("reports updated and not_found in input order", async () => {
        await seed();
        const result = (
          await memoryDomain.editMemories([
            { id: 99, text: "Ghost" },
            { id: 1, text: "Edited" },
          ])
        )._unsafeUnwrap();

        expect(result).toEqual([
          { id: 99, status: "not_found" },
          { id: 1, status: "updated" },
        ]);
        const row = await harness.db
          .selectFrom("memories")
          .select("text")
          .where("id", "=", 1)
          .executeTakeFirstOrThrow();
        expect(row.text).toBe("Edited");
      });

      it("marks unique violation failed while later edit still succeeds", async () => {
        await seed();
        await harness.db
          .updateTable("memories")
          .set({ source: "s" })
          .where("id", "in", [1, 2, 3])
          .execute();
        const result = (
          await memoryDomain.editMemories([
            { id: 1, text: "Two" },
            { id: 3, text: "Fine" },
          ])
        )._unsafeUnwrap();

        expect(result).toEqual([
          { id: 1, status: "failed" },
          { id: 3, status: "updated" },
        ]);
      });

      it("sets date to null", async () => {
        await seed();
        const result = (await memoryDomain.editMemories([{ id: 1, date: null }]))._unsafeUnwrap();

        expect(result).toEqual([{ id: 1, status: "updated" }]);
        const row = await harness.db
          .selectFrom("memories")
          .select(["date", "text"])
          .where("id", "=", 1)
          .executeTakeFirstOrThrow();
        expect(row.date).toBeNull();
        expect(row.text).toBe("One");
      });

      it("marks edit with neither text nor date failed while later edits still run", async () => {
        await seed();
        const result = (
          await memoryDomain.editMemories([{ id: 1 }, { id: 2, text: "Fine" }])
        )._unsafeUnwrap();

        expect(result).toEqual([
          { id: 1, status: "failed" },
          { id: 2, status: "updated" },
        ]);
      });

      it("returns empty result for empty input", async () => {
        expect((await memoryDomain.editMemories([]))._unsafeUnwrap()).toEqual([]);
      });
    });

    describe("deleteMemories", () => {
      it("reports deleted and not_found in input order", async () => {
        await harness.db
          .insertInto("memories")
          .values([
            { id: 1, text: "One", date: null },
            { id: 2, text: "Two", date: null },
          ])
          .execute();

        const result = (await memoryDomain.deleteMemories([2, 42, 1]))._unsafeUnwrap();

        expect(result).toEqual([
          { id: 2, status: "deleted" },
          { id: 42, status: "not_found" },
          { id: 1, status: "deleted" },
        ]);
        expect(await harness.db.selectFrom("memories").selectAll().execute()).toHaveLength(0);
      });

      it("returns empty result for empty input", async () => {
        expect((await memoryDomain.deleteMemories([]))._unsafeUnwrap()).toEqual([]);
      });
    });
  });
});
