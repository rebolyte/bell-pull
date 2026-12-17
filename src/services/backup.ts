import * as path from "node:path";
import { type Kysely, type MigrationInfo, sql } from "kysely";
import { DateTime } from "luxon";
import { ResultAsync } from "neverthrow";
import { type AppError, dbError } from "../errors.ts";

export const hasWork = (direction: string, migrations: readonly MigrationInfo[]): boolean =>
  direction === "down"
    ? migrations.some((m) => m.executedAt)
    : migrations.some((m) => !m.executedAt);

export const backupPath = (dbPath: string, now: DateTime): string => {
  const { dir, name, ext } = path.parse(dbPath);
  const stamp = now.toUTC().toFormat("yyyyMMdd'T'HHmmssSSS'Z'");
  return path.join(dir, `${name}.backup-${stamp}${ext}`);
};

export const backupDatabase = <T>(db: Kysely<T>, target: string): ResultAsync<string, AppError> =>
  ResultAsync.fromPromise(
    sql`VACUUM INTO ${target}`.execute(db).then(() => target),
    dbError("Failed to back up database"),
  );
