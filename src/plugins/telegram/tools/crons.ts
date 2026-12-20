import { DateTime } from "luxon";
import { Result } from "neverthrow";
import * as R from "remeda";
import * as z from "zod";
import { CronLogState, type CronLogRow } from "../../../domains/cron-log/schema.ts";
import { databaseFailure, defineTool } from "./define.ts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const RESULT_CHARS = 200;
const UNAVAILABLE = "error details unavailable";

const input = z.strictObject({
  job_name: z.string().min(1).optional().describe("Exact cron job name to show runs for"),
  failed_only: z.boolean().optional().describe("Only show failed runs"),
  limit: z.int().optional().describe("Maximum runs, default 20, at most 50"),
});

const truncate = (text: string) =>
  text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}...` : text;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const parseJson = Result.fromThrowable((text: string): unknown => JSON.parse(text));

const topLevelMessage = (stored: string | null): string => {
  const parsed = parseJson(stored ?? "null").unwrapOr(null);
  const message = R.isPlainObject(parsed) ? parsed.message : undefined;
  return typeof message === "string" && message.trim() ? truncate(oneLine(message)) : UNAVAILABLE;
};

const duration = (ms: number | null) =>
  ms === null ? "n/a" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;

const finishedAt = (createdAt: string, timezone: string) => {
  const local = DateTime.fromSQL(createdAt, { zone: "utc" }).setZone(timezone);
  return local.isValid ? local.toFormat("yyyy-MM-dd HH:mm") : createdAt;
};

const formatRun = (row: CronLogRow, timezone: string) => {
  const failed = row.state === CronLogState.ERROR;
  const detail = failed
    ? topLevelMessage(row.error)
    : row.result
      ? truncate(oneLine(row.result))
      : "";
  return [
    finishedAt(row.createdAt, timezone),
    row.jobName,
    failed ? "failed" : "ok",
    duration(row.durationMs),
    ...(detail ? [detail] : []),
  ].join(" | ");
};

const filterText = (jobName?: string, failedOnly?: boolean) =>
  [...(jobName ? [`job "${jobName}"`] : []), ...(failedOnly ? ["failed runs only"] : [])].join(
    ", ",
  );

export const cronTools = [
  defineTool({
    name: "list_cron_runs",
    description:
      "List recent runs of scheduled cron jobs (syncs, imports, the daily brief), newest first. Call when the user asks whether a scheduled job, sync or briefing ran, when it last ran, or why one failed. Covers past runs, including manual runs started from the dashboard. Each line: finish time (local) | job | ok/failed | duration | result or error message. Schedules and enabled state are not here, use list_plugins for those. job_name must match exactly; use failed_only to find failures.",
    schema: input,
    readOnly: true,
    async execute({ job_name, failed_only, limit }, { cronLog, log, timezone }) {
      const result = await cronLog.query({
        jobName: job_name,
        state: failed_only ? CronLogState.ERROR : undefined,
        limit: R.clamp(limit ?? DEFAULT_LIMIT, { min: 1, max: MAX_LIMIT }),
      });
      if (result.isErr())
        return databaseFailure(log, result.error, "could not read cron history", 0);
      const filter = filterText(job_name, failed_only);
      const content = result.value.length
        ? result.value.map((row) => formatRun(row, timezone)).join("\n")
        : `No cron runs recorded${filter ? ` for ${filter}` : ""}. This means none were logged, not that the job doesn't exist or never ran before logging began.`;
      return { content, saved: 0, failed: 0 };
    },
  }),
];
