import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { sql } from "kysely";
import { DateTime } from "luxon";
import { backupPath } from "./backup.ts";
import { createDatabase } from "./database.ts";

describe("backupPath", () => {
  it("puts a UTC timestamp before the extension, next to the database", () => {
    const now = DateTime.fromISO("2026-12-16T20:04:05.678-08:00");
    expect(backupPath("/app/data/bell-pull.db", now)).toBe(
      "/app/data/bell-pull.backup-20261217T040405678Z.db",
    );
  });
});

describe("migrate.ts", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bell-pull-migrate-"));
    dbPath = path.join(dir, "test.db");
  });

  afterEach(() => rmSync(dir, { recursive: true }));

  const migrate = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "migrate.ts", ...args], {
      env: {
        ...process.env,
        DATABASE_PATH: dbPath,
        TELEGRAM_BOT_TOKEN: "1:test",
        TELEGRAM_CHAT_ID: "1",
        TELEGRAM_WEBHOOK_SECRET: "test-secret",
        SECRETS_KEY: Buffer.alloc(32, 1).toString("base64"),
        ANTHROPIC_API_KEY: "test",
      },
    }).exitCode;

  const backups = () => readdirSync(dir).filter((f) => f.includes(".backup-"));

  const countMigrations = async (file: string) => {
    const db = createDatabase(file);
    const { rows } = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      db,
    );
    await db.destroy();
    return rows[0].n;
  };

  it("backs up only an existing database with something to apply", async () => {
    expect(migrate()).toBe(0);
    expect(existsSync(dbPath)).toBe(true);
    expect(migrate()).toBe(0);
    expect(backups()).toEqual([]);

    const before = await countMigrations(dbPath);
    expect(migrate("down")).toBe(0);
    expect(backups()).toHaveLength(1);
    expect(await countMigrations(path.join(dir, backups()[0]))).toBe(before);
    expect(await countMigrations(dbPath)).toBe(before - 1);

    expect(migrate()).toBe(0);
    expect(backups()).toHaveLength(2);
  });

  it("skips the backup with --dev", () => {
    expect(migrate()).toBe(0);
    expect(migrate("down", "--dev")).toBe(0);
    expect(backups()).toEqual([]);
  });

  it("does nothing for an unknown direction", () => {
    expect(migrate()).toBe(0);
    expect(migrate("sideways")).toBe(1);
    expect(backups()).toEqual([]);
  });
});
