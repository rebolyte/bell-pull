import { describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { FileMigrationProvider, Migrator, sql } from "kysely";
import { createDatabase } from "../../services/database.ts";

const MIGRATION_6 = "0006_memories_fts";

const setup = async (configs: Record<string, unknown>) => {
  const db = createDatabase(":memory:");
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(process.cwd(), "migrations"),
    }),
  });
  expect((await migrator.migrateTo(MIGRATION_6)).error).toBeUndefined();
  await sql`DELETE FROM plugin_configs`.execute(db);
  for (const [name, config] of Object.entries(configs)) {
    await sql`INSERT INTO plugin_configs (plugin_name, config) VALUES (${name}, ${JSON.stringify(config)})`.execute(
      db,
    );
  }
  expect((await migrator.migrateToLatest()).error).toBeUndefined();
  const rows = await sql<{ id: number; pluginName: string; config: string }>`
    SELECT id, plugin_name, config FROM plugin_configs`.execute(db);
  const archived = await sql<{ tableName: string; recordId: string; data: string }>`
    SELECT table_name, record_id, data FROM archive WHERE table_name = 'plugin_configs'`.execute(
    db,
  );
  await db.destroy();
  return {
    configs: Object.fromEntries(rows.rows.map((r) => [r.pluginName, JSON.parse(r.config)])),
    ids: Object.fromEntries(rows.rows.map((r) => [r.pluginName, r.id])),
    archived: archived.rows,
  };
};

describe("migration 0007 clear tag system prompt", () => {
  it("archives and removes a prompt with tag instructions, keeping other keys", async () => {
    const prompt = "Use <createMemories>[]</createMemories> to save";
    const r = await setup({ telegram: { systemPrompt: prompt, backstory: "b" } });

    expect(r.configs.telegram).toEqual({ backstory: "b" });
    expect(r.archived).toHaveLength(1);
    expect(r.archived[0].recordId).toBe(String(r.ids.telegram));
    expect(JSON.parse(r.archived[0].data)).toEqual({ systemPrompt: prompt });
  });

  it("leaves a custom prompt without tags untouched", async () => {
    const config = { systemPrompt: "Be brief", backstory: "b" };
    const r = await setup({ telegram: config });

    expect(r.configs.telegram).toEqual(config);
    expect(r.archived).toEqual([]);
  });

  it("leaves a config without systemPrompt untouched", async () => {
    const config = { backstory: "b" };
    const r = await setup({ telegram: config });

    expect(r.configs.telegram).toEqual(config);
    expect(r.archived).toEqual([]);
  });

  it("does not touch other plugins", async () => {
    const other = { systemPrompt: "<recordMetrics>" };
    const r = await setup({ telegram: { systemPrompt: "<deleteMetrics>" }, other });

    expect(r.configs.telegram).toEqual({});
    expect(r.configs.other).toEqual(other);
    expect(r.archived).toHaveLength(1);
  });
});
