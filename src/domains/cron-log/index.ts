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

type CronLogQuery = { jobName?: string; state?: number; limit?: number };

const query =
  ({ db }: CronLogDeps) =>
  ({ jobName, state, limit = 50 }: CronLogQuery = {}): ResultAsync<CronLogRow[], AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("cronLog")
        .selectAll()
        .$if(jobName !== undefined, (q) => q.where("jobName", "=", jobName!))
        .$if(state !== undefined, (q) => q.where("state", "=", state!))
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .execute(),
      dbError("Failed to query cron log"),
    ).andThen((rows) => Result.combine(rows.map(parseCronLogRow)));

export const makeCronLogDomain = (deps: CronLogDeps) => bindDeps(deps, { write, query });

export type CronLogDomain = ReturnType<typeof makeCronLogDomain>;
