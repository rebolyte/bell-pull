import * as R from "remeda";
import * as z from "zod";
import { CronLogState, type CronLogRow, runDetail } from "../../../domains/cron-log/schema.ts";
import { formatTimestamp } from "../../../utils/date.ts";
import { clip } from "../../../utils/string.ts";
import { databaseFailure, defineTool } from "./define.ts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_DETAIL_LENGTH = 200;

const input = z.strictObject({
  job_name: z.string().min(1).optional().describe("Exact cron job name to show runs for"),
  failed_only: z.boolean().optional().describe("Only show failed runs"),
  limit: z.int().optional().describe("Maximum runs, default 20, at most 50"),
});

export const cronTools = [
  defineTool({
    name: "list_cron_runs",
    description:
      "List past runs of cron jobs (syncs, imports, the daily brief), newest first, including manual runs from the dashboard. Call when the user asks whether a job, sync or briefing ran, when it last ran, or why it failed. Each line: local finish time | job | ok/failed | duration | result or error message. For schedules, job names and enabled state, use list_plugins.",
    schema: input,
    readOnly: true,
    async execute({ job_name, failed_only, limit = DEFAULT_LIMIT }, { cronLog, log, timezone }) {
      const runs = await cronLog.query({
        jobName: job_name,
        state: failed_only ? CronLogState.ERROR : undefined,
        limit: R.clamp(limit, { min: 1, max: MAX_LIMIT }),
      });
      if (runs.isErr()) return databaseFailure(log, runs.error, "could not read cron history", 0);

      const content = runs.value.length
        ? runs.value.map((run) => describeRun(run, timezone)).join("\n")
        : "No matching runs are logged. The job may still exist: check list_plugins.";
      return { content, saved: 0, failed: 0 };
    },
  }),
];

function describeRun(run: CronLogRow, timezone: string) {
  return [
    formatTimestamp(run.createdAt, timezone),
    run.jobName,
    run.state === CronLogState.ERROR ? "failed" : "ok",
    `${run.durationMs}ms`,
    clip(runDetail(run), MAX_DETAIL_LENGTH),
  ].join(" | ");
}
