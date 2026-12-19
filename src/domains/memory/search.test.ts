import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { FileMigrationProvider, Migrator, sql } from "kysely";
import { DateTime } from "luxon";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import { createDatabase } from "../../services/database.ts";
import type { AppConfig } from "../../services/config.ts";
import { useHarness } from "../../utils/harness.ts";
import type { PluginConfig } from "../plugins/index.ts";
import { makeMemoryDomain, type MemoryDomain } from "./index.ts";

const BEFORE = "0005_memories_trigger_and_cron_log";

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

  const integrity = (db: ReturnType<typeof createDatabase> = harness.db) =>
    sql`INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)`.execute(db);

  const idOf = async (text: string) =>
    (
      await harness.db
        .selectFrom("memories")
        .select("id")
        .where("text", "=", text)
        .executeTakeFirstOrThrow()
    ).id;

  const found = async (params: Parameters<MemoryDomain["searchMemories"]>[0]) =>
    (await memory.searchMemories(params))._unsafeUnwrap().map((m) => m.text);

  it("keeps the index in step with inserts, edits, tag upserts and deletes", async () => {
    await insert([{ text: "Dentist appointment", date: "2024-06-15" }]);
    const id = await idOf("Dentist appointment");
    expect(await ftsIds("dentist")).toEqual([id]);

    await memory.editMemories([{ id, date: "2024-06-20" }]);
    expect(await ftsIds("dentist")).toEqual([id]);
    await memory.editMemories([{ id, text: "Plumber visit" }]);
    expect(await ftsIds("dentist")).toEqual([]);
    expect(await ftsIds("plumber")).toEqual([id]);

    const tags = (names: string[]) =>
      memory.createMemories([{ text: "Standup", externalId: "e1", tags: names }], pluginConfig);
    await tags(["work"]);
    expect(await ftsIds("work")).toHaveLength(1);
    await tags(["office"]);
    expect(await ftsIds("work")).toEqual([]);
    expect(await ftsIds("office")).toHaveLength(1);

    await memory.deleteMemories([await idOf("Standup")]);
    expect(await ftsIds("standup")).toEqual([]);
    await integrity();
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

    const searchObjects = (db: ReturnType<typeof createDatabase>) =>
      sql`SELECT name FROM sqlite_master WHERE name LIKE 'memories_fts%' OR name LIKE 'idx_memories_nullable%'`.execute(
        db,
      );

    const insertTea = (db: ReturnType<typeof createDatabase>) =>
      db
        .insertInto("memories")
        .values({ text: "Tea" })
        .onConflict((oc) => oc.doNothing())
        .returning("id")
        .execute();

    it("reports conflicting IDs and changes nothing when duplicates exist", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      try {
        expect((await m.migrateTo(BEFORE)).error).toBeUndefined();
        const originals = [
          { id: 12, text: "Tea", tags: '["home"]' },
          { id: 23, text: "Tea", tags: '["work"]' },
        ];
        await db.insertInto("memories").values(originals).execute();

        const result = await m.migrateToLatest();

        expect(String(result.error)).toContain("12,23");
        expect(
          await db.selectFrom("memories").select(["id", "text", "tags"]).orderBy("id").execute(),
        ).toEqual(originals);
        const created = await searchObjects(db);
        expect(created.rows).toEqual([]);
      } finally {
        await db.destroy();
      }
    });

    it("goes up, down and up again on a populated database", async () => {
      const db = createDatabase(":memory:");
      const m = migrator(db);
      try {
        expect((await m.migrateToLatest()).error).toBeUndefined();
        const [original] = await insertTea(db);
        expect(await insertTea(db)).toEqual([]);
        await db
          .insertInto("memories")
          .values([
            { text: "Tea", source: "" },
            { text: "Tea", date: "" },
          ])
          .execute();
        await db.deleteFrom("memories").where("id", "!=", original.id).execute();

        expect((await m.migrateTo(BEFORE)).error).toBeUndefined();
        const leftover = await searchObjects(db);
        expect(leftover.rows).toEqual([]);
        const [duplicate] = await insertTea(db);
        expect(duplicate.id).not.toBe(original.id);
        await db.deleteFrom("memories").where("id", "=", duplicate.id).execute();

        expect((await m.migrateToLatest()).error).toBeUndefined();
        expect(await insertTea(db)).toEqual([]);
        const rows = await sql<{ rowid: number }>`
          SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'tea'`.execute(db);
        expect(rows.rows).toEqual([{ rowid: original.id }]);
        await integrity(db);
      } finally {
        await db.destroy();
      }
    });
  });

  describe("searchMemories", () => {
    it("filters by inclusive date range, alone or with a query, excluding undated", async () => {
      await insert([
        { text: "before", date: "2024-06-09" },
        { text: "b", date: "2024-06-12T15:00:00" },
        { text: "a", date: "2024-06-10" },
        { text: "after", date: "2024-06-13" },
        { text: "dentist in range", date: "2024-06-11" },
        { text: "dentist early", date: "2024-06-01" },
        { text: "dentist undated" },
      ]);

      expect(await found({ from: "2024-06-10", to: "2024-06-12" })).toEqual([
        "a",
        "dentist in range",
        "b",
      ]);
      expect(await found({ from: "2024-06-12" })).toEqual(["b", "after"]);
      expect(await found({ to: "2024-06-09" })).toEqual(["dentist early", "before"]);
      expect(await found({ query: "dentist", from: "2024-06-10", to: "2024-06-20" })).toEqual([
        "dentist in range",
      ]);
    });

    it("survives hostile queries and still matches stems, tags, apostrophes and accents", async () => {
      await insert([
        { text: "Dentist appointment" },
        { text: "Mom birthday dinner", date: "2024-06-15" },
        { text: "Standup", tags: ["work"] },
        { text: "Dinner at the café" },
      ]);

      for (const query of ['"', "-foo", "NEAR(", "a:b", "*", "OR", "", "😀", 'x" OR "y']) {
        expect((await memory.searchMemories({ query })).isOk()).toBe(true);
      }
      expect(await found({ query: "dentists" })).toEqual(["Dentist appointment"]);
      expect(await found({ query: "work" })).toEqual(["Standup"]);
      expect(await found({ query: "mom's" })).toEqual(["Mom birthday dinner"]);
      expect(await found({ query: "cafe" })).toEqual(["Dinner at the café"]);
      expect(await found({ query: "?!", from: "2024-06-01", to: "2024-06-30" })).toEqual([
        "Mom birthday dinner",
      ]);
      expect(await found({ query: "?!" })).toEqual([]);
      expect(await found({})).toEqual([]);
    });

    it("defaults the limit to 20 and caps it at 50", async () => {
      await insert(Array.from({ length: 60 }, (_, i) => ({ text: `dentist ${i}` })));
      const count = async (limit?: number) => (await found({ query: "dentist", limit })).length;

      expect(await count()).toBe(20);
      expect(await count(5)).toBe(5);
      expect(await count(1000)).toBe(50);
    });
  });

  describe("getPromptMemories", () => {
    const today = DateTime.fromISO("2024-06-15", { zone: "UTC" });
    const opts = { inlineThreshold: 5, daysBack: 7, daysAhead: 14, recentUndated: 2, today };

    it("windows dated rows inclusively and appends recent undated by recency, capped", async () => {
      await harness.db
        .insertInto("memories")
        .values([
          { text: "too early", date: "2024-06-07", lastModified: "2024-01-01 00:00:00" },
          { text: "start", date: "2024-06-08", lastModified: "2024-01-01 00:00:00" },
          { text: "end", date: "2024-06-29T10:00:00", lastModified: "2024-01-01 00:00:00" },
          { text: "too late", date: "2024-06-30", lastModified: "2024-01-01 00:00:00" },
          { text: "newer", lastModified: "2024-03-01 00:00:00" },
          { text: "tie, lower ID", lastModified: "2024-02-01 00:00:00" },
          { text: "tie, higher ID", lastModified: "2024-02-01 00:00:00" },
          { text: "oldest", lastModified: "2024-01-01 00:00:00" },
        ])
        .execute();

      const res = (await memory.getPromptMemories(opts))._unsafeUnwrap();

      expect(res.memories.map((m) => m.text)).toEqual(["start", "end", "newer", "tie, higher ID"]);
      expect(res.omitted).toBe(4);
    });
  });
});
