import * as z from "zod";
import { parseToResult } from "../../utils/validate.ts";

export const CronLogState = { OK: 0, ERROR: 1 } as const;

export const CronLogRowSchema = z.object({
  id: z.number(),
  jobName: z.string(),
  state: z.number(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().nullable(),
  createdAt: z.string(),
});

export type CronLogRow = z.output<typeof CronLogRowSchema>;
export const parseCronLogRow = parseToResult(CronLogRowSchema);

export const runStatus = ({ state }: CronLogRow) =>
  state === CronLogState.ERROR ? "failed" : "ok";

// error causes can contain API keys, so only the message is shown
export const runDetail = ({ state, result, error }: CronLogRow): string =>
  state === CronLogState.ERROR
    ? error
      ? (JSON.parse(error) as { message: string }).message
      : "no error details"
    : (result ?? "no result");

export const CronLogEntrySchema = z.object({
  jobName: z.string().min(1),
  state: z.number().refine((v) => v === 0 || v === 1),
  result: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  durationMs: z.number().optional(),
});

export type CronLogEntry = z.input<typeof CronLogEntrySchema>;
