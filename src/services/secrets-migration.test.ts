import { afterEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { FileMigrationProvider, Migrator, sql } from "kysely";
import { createDatabase } from "./database.ts";
import { testConfig } from "../../tests/fixtures/config.ts";

const migrator = (db: ReturnType<typeof createDatabase>) =>
  new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(process.cwd(), "migrations"),
    }),
  });

const original = process.env.SECRETS_KEY;
afterEach(() => {
  if (original === undefined) delete process.env.SECRETS_KEY;
  else process.env.SECRETS_KEY = original;
});

const rawConfigs = async (db: ReturnType<typeof createDatabase>) =>
  Object.fromEntries(
    (
      await sql<{
        pluginName: string;
        config: string;
      }>`SELECT plugin_name AS pluginName, config FROM plugin_configs`.execute(db)
    ).rows.map((r) => [r.pluginName, JSON.parse(r.config) as Record<string, unknown>]),
  );

describe("0009 encrypt plugin secrets", () => {
  const seed = async () => {
    const db = createDatabase(":memory:");
    expect((await migrator(db).migrateTo("0008_message_llm_request")).error).toBeUndefined();
    await sql`INSERT INTO plugin_configs (plugin_name, config, enabled) VALUES
      ('openweather', '{"apiKey":"k","units":"metric"}', 1),
      ('google-calendar', '{"clientSecret":"cs","accessToken":"at","refreshToken":null}', 1)`.execute(
      db,
    );
    return db;
  };

  it("encrypts legacy plaintext on up and restores on down", async () => {
    process.env.SECRETS_KEY = testConfig.SECRETS_KEY;
    const db = await seed();

    expect((await migrator(db).migrateToLatest()).error).toBeUndefined();
    const up = await rawConfigs(db);
    expect(up.openweather?.apiKey).toStartWith("enc:v1:");
    expect(up.openweather?.units).toBe("metric");
    expect(up["google-calendar"]?.clientSecret).toStartWith("enc:v1:");
    expect(up["google-calendar"]?.refreshToken).toBeNull();

    expect((await migrator(db).migrateTo("0008_message_llm_request")).error).toBeUndefined();
    const down = await rawConfigs(db);
    expect(down.openweather).toEqual({ apiKey: "k", units: "metric" });
    await db.destroy();
  });

  it("fails without SECRETS_KEY when secrets need encrypting", async () => {
    delete process.env.SECRETS_KEY;
    const db = await seed();
    expect((await migrator(db).migrateToLatest()).error).toBeDefined();
    await db.destroy();
  });
});
