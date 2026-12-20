import { sql } from "kysely";
import { Result, ResultAsync } from "neverthrow";
import { type CronLogEntry, type CronLogRow, parseCronLogRow } from "./schema.ts";
import { type AppError, dbError } from "../../errors.ts";
import { bindDeps } from "../../utils/bind-deps.ts";
import type { Deps } from "../../types/index.ts";

type CronLogDeps = Deps<"db" | "log">;

const write =
  ({ db }: CronLogDeps) =>
  (entry: CronLogEntry): ResultAsync<void, AppError> =>
    ResultAsync.fromPromise(
      db
        .insertInto("cronLog")
        .values({
          jobName: entry.jobName,
          state: entry.state,
          result: entry.result ?? null,
          error: entry.error ?? null,
          durationMs: entry.durationMs ?? null,
        })
        .execute(),
      dbError("Failed to write cron log"),
    ).map(() => {});

type CronLogQuery = { jobName?: string; state?: number; limit?: number; offset?: number };

const query =
  ({ db }: CronLogDeps) =>
  ({ jobName, state, limit = 50, offset = 0 }: CronLogQuery = {}): ResultAsync<
    CronLogRow[],
    AppError
  > => {
    const all = db.selectFrom("cronLog").selectAll();
    const forJob = jobName === undefined ? all : all.where("jobName", "=", jobName);
    const matching = state === undefined ? forJob : forJob.where("state", "=", state);
    return ResultAsync.fromPromise(
      matching
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .offset(offset)
        .execute(),
      dbError("Failed to query cron log"),
    ).andThen((rows) => Result.combine(rows.map(parseCronLogRow)));
  };

const countRuns =
  ({ db }: CronLogDeps) =>
  (): ResultAsync<number, AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("cronLog")
        .select(sql<number>`count(*)`.as("total"))
        .executeTakeFirstOrThrow(),
      dbError("Failed to count cron runs"),
    ).map(({ total }) => total);

const latestRuns =
  ({ db }: CronLogDeps) =>
  (): ResultAsync<CronLogRow[], AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("cronLog")
        .selectAll()
        .where("id", "in", (qb) =>
          qb
            .selectFrom("cronLog")
            .select((eb) => eb.fn.max("id").as("id"))
            .groupBy("jobName"),
        )
        .execute(),
      dbError("Failed to fetch latest cron runs"),
    ).andThen((rows) => Result.combine(rows.map(parseCronLogRow)));

export const makeCronLogDomain = (deps: CronLogDeps) =>
  bindDeps(deps, { write, query, countRuns, latestRuns });

export type CronLogDomain = ReturnType<typeof makeCronLogDomain>;
