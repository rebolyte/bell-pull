import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";
import { FileMigrationProvider, Migrator } from "kysely";
import { parseArgs } from "node:util";
import { DateTime } from "luxon";
import { backupDatabase, backupPath, hasWork } from "./src/services/backup.ts";
import { createDatabase } from "./src/services/database.ts";
import { createConfig } from "./src/services/config.ts";

async function runMigration() {
  const config = createConfig();
  const dbExists = existsSync(config.DATABASE_PATH);
  const db = createDatabase(config.DATABASE_PATH);

  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      // This needs to be an absolute path.
      migrationFolder: path.join(process.cwd(), "migrations"),
    }),
  });

  const { values: flags, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: "boolean", short: "h" },
      direction: { type: "string", short: "d", default: "latest" },
      dev: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (flags.help) {
    console.log("Usage: bun migrate.ts [direction] [--dev]");
    console.log("Directions: latest (default), up, down");
    console.log("--dev: skip the database backup");
    process.exit(0);
  }

  // Handle positional arg if flag not provided
  const direction = positionals[0] || flags.direction;

  if (!["latest", "up", "down"].includes(direction)) {
    console.error(`Unknown direction: ${direction}`);
    process.exit(1);
  }

  if (!flags.dev && dbExists && hasWork(direction, await migrator.getMigrations())) {
    const backup = await backupDatabase(db, backupPath(config.DATABASE_PATH, DateTime.now()));
    if (backup.isErr()) {
      console.error("backup failed, nothing was migrated");
      console.error(backup.error);
      process.exit(1);
    }
    console.log(`backed up database to ${backup.value}`);
  }

  let result;

  switch (direction) {
    case "up":
      console.log("Migrating up...");
      result = await migrator.migrateUp();
      break;
    case "down":
      console.log("Migrating down...");
      result = await migrator.migrateDown();
      break;
    default:
      console.log("Migrating to latest...");
      result = await migrator.migrateToLatest();
  }

  const { error, results } = result;

  results?.forEach((it) => {
    if (it.status === "Success") {
      console.log(`migration "${it.migrationName}" was executed successfully`);
    } else if (it.status === "Error") {
      console.error(`failed to execute migration "${it.migrationName}"`);
    }
  });

  if (error) {
    console.error("failed to migrate");
    console.error(error);
    process.exit(1);
  }

  await db.destroy();
}

runMigration();
