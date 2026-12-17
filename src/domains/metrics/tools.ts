import type { ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import * as R from "remeda";
import * as z from "zod";
import {
  defineTool,
  type ItemResult,
  makeParser,
  type Outcome,
  recoverDbError,
  runParsed,
  settle,
  type ToolAction,
  type ToolContext,
} from "../tools.ts";
import type { ToolCall } from "../../services/llm.ts";
import type { Logger } from "../../services/logger.ts";
import type { MetricsDomain } from "./index.ts";

const metricName = z
  .string()
  .min(1)
  .describe('snake_case metric name, e.g. "mood", "energy_level", "caffeine_cups"');

const recordInput = z.strictObject({
  metrics: z
    .array(
      z.strictObject({
        metric: metricName,
        value: z.number(),
        unit: z.string().optional().describe('e.g. "score", "cups", "kg"'),
        date: z.iso.date().optional().describe("yyyy-MM-dd; defaults to today"),
        description: z.string().optional(),
      }),
    )
    .min(1),
});

const deleteInput = z.strictObject({
  metrics: z
    .array(
      z.strictObject({
        metric: metricName,
        date: z.iso.date().describe("Date of the entry to delete (yyyy-MM-dd)"),
      }),
    )
    .min(1),
});

export const metricsToolSchemas = {
  record_metrics: recordInput,
  delete_metrics: deleteInput,
};

export type MetricsToolAction = ToolAction<typeof metricsToolSchemas>;

export const metricsToolDescriptions = {
  record_metrics:
    "Record numeric personal metrics over time. Call when the user reports quantifiable personal data (mood, energy, pain level, caffeine intake, etc). Do not record metrics Apple Health already tracks (steps, sleep, heart rate, screen time). Recording the same metric for the same date again replaces the earlier value.",
  delete_metrics:
    "Delete recorded metric entries. Call when the user asks to remove or discard a recorded metric value. Both the metric name and the date are required.",
};

export const metricsTools = R.keys(metricsToolSchemas).map((name) =>
  defineTool(name, metricsToolDescriptions[name], metricsToolSchemas[name]),
);

export const parseMetricsCall = makeParser(metricsToolSchemas);

export type MetricsToolFns = Pick<MetricsDomain, "record" | "deleteMetrics"> & { log: Logger };

export type MetricsToolDeps = MetricsToolFns & { ctx: ToolContext };

const executeMetricsTool =
  ({ ctx, ...fns }: MetricsToolDeps) =>
  (call: ToolCall, action: MetricsToolAction): ResultAsync<Outcome, never> =>
    match(action)
      .with({ name: "record_metrics" }, ({ input }) => {
        const entries = R.uniqueBy(
          input.metrics
            .map((m) => ({
              ...m,
              date: m.date ?? ctx.today,
              source: ctx.pluginConfig?.pluginName ?? "conversation",
              sourcePluginId: ctx.pluginConfig?.id,
            }))
            .reverse(),
          (e) => `${e.metric}\u0000${e.date}`,
        ).reverse();
        return fns
          .record(entries)
          .map(({ recorded }) => {
            const lines = entries.map(
              (e): ItemResult => ({
                line: `recorded ${e.metric} ${e.date}: ${e.value}${e.unit ? ` ${e.unit}` : ""}`,
                status: "changed",
              }),
            );
            const outcome = settle(call, lines);
            return outcome.kind === "done" ? { ...outcome, changed: recorded } : outcome;
          })
          .orElse(
            recoverDbError(fns.log, call, entries.length, "database error, nothing was recorded"),
          );
      })
      .with({ name: "delete_metrics" }, ({ input }) => {
        const metrics = R.uniqueBy(input.metrics, (m) => `${m.metric}\u0000${m.date}`);
        return fns
          .deleteMetrics(metrics)
          .map((results) =>
            settle(
              call,
              results.map(
                (r): ItemResult =>
                  r.status === "deleted"
                    ? { line: `deleted ${r.metric} ${r.date}`, status: "changed" }
                    : { line: `not found: ${r.metric} ${r.date}`, status: "failed" },
              ),
            ),
          )
          .orElse(
            recoverDbError(fns.log, call, metrics.length, "database error, nothing was deleted"),
          );
      })
      .exhaustive();

export const runMetricsTool = (deps: MetricsToolDeps) => runParsed(executeMetricsTool(deps));
