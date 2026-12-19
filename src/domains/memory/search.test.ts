import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { FileMigrationProvider, Migrator, sql } from "kysely";
import { DateTime } from "luxon";
import { useHarness } from "../../utils/harness.ts";
import { createDatabase } from "../../services/database.ts";
import type { AppConfig } from "../../services/config.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { PluginConfig } from "../plugins/index.ts";
import { makeMemoryDomain, type MemoryDomain } from "./index.ts";

const MIGRATION_5 = "0005_memories_trigger_and_cron_log";
const MIGRATION_6 = "0006_memories_fts";
const MIGRATION_7 = "0007_memory_uniqueness";

const pluginConfig: PluginConfig = {
  id: 1,
  pluginName: "p",
  config: {},
  enabled: true,
  createdAt: "2024-01-01",
  lastModified: "2024-01-01",
};

describe("memory search", () => {
  const harness = useHarness();
  let memory: MemoryDomain;

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    memory = makeMemoryDomain({
      config: { TIMEZONE: "UTC" } as AppConfig,
      db: harness.db,
      log: silentLogger,
    });
  });

  afterAll(async () => {
    await harness.teardown();
  });

  const insert = (rows: { text: string; date?: string | null; tags?: string[] }[]) =>
    harness.db
      .insertInto("memories")
      .values(
        rows.map((r) => ({
          text: r.text,
          date: r.date ?? null,
          tags: r.tags ? JSON.stringify(r.tags) : null,
        })),
      )
      .execute();

  const ftsIds = async (match: string) =>
    (
      await sql<{
        rowid: number;
      }>`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ${match} ORDER BY rowid`.execute(
        harness.db,
      )
    ).rows.map((r) => r.rowid);

  const integrity = () =>
    sql`INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)`.execute(
      harness.db,
    );

  const idOf = async (text: string) =>
    (
      await harness.db
        .selectFrom("memories")
        .select("id")
        .where("text", "=", text)
        .executeTakeFirstOrThrow()
    ).id;

  describe("index sync", () => {
    it("indexes inserts", async () => {
      await insert([{ text: "Dentist appointment" }]);
      expect(await ftsIds("dentist")).toEqual([await idOf("Dentist appointment")]);
      await integrity();
    });

    it("reindexes on text edit", async () => {
      await insert([{ text: "Dentist appointment" }]);
      const id = await idOf("Dentist appointment");
      await memory.editMemories([{ id, text: "Plumber visit" }]);
      expect(await ftsIds("dentist")).toEqual([]);
      expect(await ftsIds("plumber")).toEqual([id]);
      await integrity();
    });

    it("keeps index valid on date-only edit", async () => {
      await insert([{ text: "Dentist appointment", date: "2024-06-15" }]);
      const id = await idOf("Dentist appointment");
      await memory.editMemories([{ id, date: "2024-06-20" }]);
      expect(await ftsIds("dentist")).toEqual([id]);
      await integrity();
    });

    it("reindexes on tag upsert and delete", async () => {
      await memory.createMemories(
        [{ text: "Standup", externalId: "e1", tags: ["work"] }],
        pluginConfig,
      );
      expect(await ftsIds("work")).toHaveLength(1);
      await memory.createMemories(
        [{ text: "Standup", externalId: "e1", tags: ["office"] }],
        pluginConfig,
      );
      expect(await ftsIds("work")).toEqual([]);
      expect(await ftsIds("office")).toHaveLength(1);
      await integrity();
      const id = await idOf("Standup");
      await memory.deleteMemories([id]);
      expect(await ftsIds("standup")).toEqual([]);
      await integrity();
    });

    it("passes integrity check after mixed operations", async () => {
      await insert([
        { text: "One", date: "2024-06-01", tags: ["a1"] },
        { text: "Two" },
        { text: "Three", date: "2024-06-03" },
      ]);
      await memory.editMemories([
        { id: await idOf("One"), text: "Uno" },
        { id: await idOf("Two"), date: "2024-07-01" },
      ]);
      await memory.deleteMemories([await idOf("Three")]);
      await insert([{ text: "Four" }]);
      await integrity();
    });
  });

  describe("migration", () => {
    const migrator = (db: ReturnType<typeof createDatabase>) =>
      new Migrator({
        db,
        provider: new FileMigrationProvider({
          fs,
          path,
          migrationFolder: path.join(process.cwd(), "migrations"),
        }),
      });

    it("backfills existing rows when migrating from 0005", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      expect((await m.migrateTo(MIGRATION_5)).error).toBeUndefined();
      await db
        .insertInto("memories")
        .values([{ text: "Old dentist note", date: null }])
        .execute();
      expect((await m.migrateTo(MIGRATION_6)).error).toBeUndefined();
      const rows = await sql<{ rowid: number }>`
        SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'dentist'`.execute(db);
      expect(rows.rows).toHaveLength(1);
      await sql`INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)`.execute(
        db,
      );
      await db.destroy();
    });

    it("reports conflicting IDs without removing existing memories", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      try {
        expect((await m.migrateTo(MIGRATION_6)).error).toBeUndefined();
        const originals = [
          { id: 12, text: "Tea", tags: '["home"]' },
          { id: 23, text: "Tea", tags: '["work"]' },
        ];
        await db.insertInto("memories").values(originals).execute();
        const result = await m.migrateTo(MIGRATION_7);
        expect(String(result.error)).toContain("12,23");
        expect(
          await db.selectFrom("memories").select(["id", "text", "tags"]).orderBy("id").execute(),
        ).toEqual(originals);
      } finally {
        await db.destroy();
      }
    });

    it("enforces nullable keys across upgrade, rollback and re-upgrade", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      const insertTea = () =>
        db
          .insertInto("memories")
          .values({ text: "Tea" })
          .onConflict((oc) => oc.doNothing())
          .returning("id")
          .execute();
      try {
        expect((await m.migrateTo(MIGRATION_6)).error).toBeUndefined();
        const [original] = await insertTea();
        expect((await m.migrateTo(MIGRATION_7)).error).toBeUndefined();
        expect(await insertTea()).toEqual([]);
        await db
          .insertInto("memories")
          .values([
            { text: "Tea", source: "" },
            { text: "Tea", date: "" },
          ])
          .execute();
        expect((await m.migrateTo(MIGRATION_6)).error).toBeUndefined();
        const [duplicate] = await insertTea();
        expect(duplicate.id).not.toBe(original.id);
        await db.deleteFrom("memories").where("id", "=", duplicate.id).execute();
        expect((await m.migrateTo(MIGRATION_7)).error).toBeUndefined();
        expect(await insertTea()).toEqual([]);
        await sql`INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)`.execute(
          db,
        );
      } finally {
        await db.destroy();
      }
    });

    it("down then up works", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      expect((await m.migrateToLatest()).error).toBeUndefined();
      expect((await m.migrateTo(MIGRATION_5)).error).toBeUndefined();
      const tables = await sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE name LIKE 'memories_fts%'`.execute(db);
      expect(tables.rows).toEqual([]);
      await db.insertInto("memories").values({ text: "Dentist", date: null }).execute();
      expect((await m.migrateToLatest()).error).toBeUndefined();
      const rows =
        await sql`SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'dentist'`.execute(db);
      expect(rows.rows).toHaveLength(1);
      await db.destroy();
    });
  });

  describe("searchMemories", () => {
    it("stems words", async () => {
      await insert([{ text: "Dentist appointment" }, { text: "Groceries" }]);
      const res = (await memory.searchMemories({ query: "dentists" }))._unsafeUnwrap();
      expect(res.map((m) => m.text)).toEqual(["Dentist appointment"]);
    });

    it("matches tags", async () => {
      await insert([{ text: "Standup", tags: ["work"] }, { text: "Other" }]);
      const res = (await memory.searchMemories({ query: "work" }))._unsafeUnwrap();
      expect(res.map((m) => m.text)).toEqual(["Standup"]);
    });

    it("orders by bm25", async () => {
      await insert([
        { text: "pizza and many other long unrelated words here to dilute" },
        { text: "pizza pizza pizza" },
      ]);
      const res = (await memory.searchMemories({ query: "pizza" }))._unsafeUnwrap();
      expect(res[0].text).toBe("pizza pizza pizza");
    });

    it("range only orders by date, inclusive, includes datetime on to day", async () => {
      await insert([
        { text: "before", date: "2024-06-09" },
        { text: "c", date: "2024-06-12T15:00:00" },
        { text: "a", date: "2024-06-10" },
        { text: "after", date: "2024-06-13" },
        { text: "undated" },
      ]);
      const res = (
        await memory.searchMemories({ from: "2024-06-10", to: "2024-06-12" })
      )._unsafeUnwrap();
      expect(res.map((m) => m.text)).toEqual(["a", "c"]);
    });

    it("supports one-sided ranges", async () => {
      await insert([
        { text: "a", date: "2024-06-10" },
        { text: "b", date: "2024-06-20" },
        { text: "undated" },
      ]);
      expect(
        (await memory.searchMemories({ from: "2024-06-15" }))._unsafeUnwrap().map((m) => m.text),
      ).toEqual(["b"]);
      expect(
        (await memory.searchMemories({ to: "2024-06-15" }))._unsafeUnwrap().map((m) => m.text),
      ).toEqual(["a"]);
    });

    it("combines query and range, excluding undated", async () => {
      await insert([
        { text: "dentist early", date: "2024-06-01" },
        { text: "dentist in range", date: "2024-06-15" },
        { text: "dentist undated" },
        { text: "plumber in range", date: "2024-06-15" },
      ]);
      const res = (
        await memory.searchMemories({ query: "dentist", from: "2024-06-10", to: "2024-06-20" })
      )._unsafeUnwrap();
      expect(res.map((m) => m.text)).toEqual(["dentist in range"]);
    });

    it("falls back to range when query cleans to nothing", async () => {
      await insert([{ text: "a", date: "2024-06-15" }, { text: "undated" }]);
      const res = (
        await memory.searchMemories({ query: "?!", from: "2024-06-01", to: "2024-06-30" })
      )._unsafeUnwrap();
      expect(res.map((m) => m.text)).toEqual(["a"]);
    });

    it("returns empty when nothing usable", async () => {
      await insert([{ text: "a" }]);
      expect((await memory.searchMemories({ query: "?!" }))._unsafeUnwrap()).toEqual([]);
      expect((await memory.searchMemories({}))._unsafeUnwrap()).toEqual([]);
    });

    it("defaults limit to 20 and clamps to 1..50", async () => {
      await insert(Array.from({ length: 60 }, (_, i) => ({ text: `dentist ${i}` })));
      const count = async (limit?: number) =>
        (await memory.searchMemories({ query: "dentist", limit }))._unsafeUnwrap().length;
      expect(await count()).toBe(20);
      expect(await count(5)).toBe(5);
      expect(await count(0)).toBe(1);
      expect(await count(-3)).toBe(1);
      expect(await count(1000)).toBe(50);
    });

    it("accepts hostile queries", async () => {
      await insert([{ text: "dentist foo" }]);
      for (const query of ['"', "-foo", "NEAR(", "a:b", "*", "OR", "", "😀", "café", 'x" OR "y']) {
        const res = await memory.searchMemories({ query });
        expect(res.isOk()).toBe(true);
      }
      expect(
        (await memory.searchMemories({ query: "-foo" }))._unsafeUnwrap().map((m) => m.text),
      ).toEqual(["dentist foo"]);
    });

    it("matches accented text", async () => {
      await insert([{ text: "Dinner at the café" }]);
      const res = (await memory.searchMemories({ query: "cafe" }))._unsafeUnwrap();
      expect(res).toHaveLength(1);
    });
  });

  describe("getPromptMemories", () => {
    const today = DateTime.fromISO("2024-06-15", { zone: "UTC" });
    const opts = { inlineThreshold: 5, daysBack: 7, daysAhead: 14, recentUndated: 2, today };

    it("returns everything under threshold", async () => {
      await insert([{ text: "far", date: "2020-01-01" }, { text: "u" }]);
      const res = (await memory.getPromptMemories(opts))._unsafeUnwrap();
      expect(res.memories.map((m) => m.text).sort()).toEqual(["far", "u"]);
      expect(res.omitted).toBe(0);
    });

    it("windows at threshold with inclusive edges", async () => {
      await insert([
        { text: "too early", date: "2024-06-07" },
        { text: "start", date: "2024-06-08" },
        { text: "end", date: "2024-06-29T10:00:00" },
        { text: "too late", date: "2024-06-30" },
        { text: "mid", date: "2024-06-15" },
      ]);
      const res = (await memory.getPromptMemories(opts))._unsafeUnwrap();
      expect(res.memories.map((m) => m.text)).toEqual(["start", "mid", "end"]);
      expect(res.omitted).toBe(2);
    });

    it("appends recent undated by lastModified desc then id desc, capped", async () => {
      await insert([
        { text: "d1", date: "2024-06-15" },
        { text: "u1" },
        { text: "u2" },
        { text: "u3" },
        { text: "u4" },
      ]);
      await harness.db
        .updateTable("memories")
        .set({ lastModified: "2024-01-01 00:00:00" })
        .where("text", "in", ["u1", "u2"])
        .execute();
      await harness.db
        .updateTable("memories")
        .set({ lastModified: "2024-02-01 00:00:00" })
        .where("text", "in", ["u3", "u4"])
        .execute();
      const res = (await memory.getPromptMemories(opts))._unsafeUnwrap();
      expect(res.memories.map((m) => m.text)).toEqual(["d1", "u4", "u3"]);
      expect(res.omitted).toBe(2);
    });
  });
});
