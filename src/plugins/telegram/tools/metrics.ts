import * as R from "remeda";
import * as z from "zod";
import { databaseFailure, defineTool, report } from "./define.ts";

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

export const metricsTools = [
  defineTool({
    name: "record_metrics",
    description:
      "Record numeric personal metrics over time. Call when the user reports quantifiable personal data (mood, energy, pain level, caffeine intake, etc). Do not record metrics Apple Health already tracks (steps, sleep, heart rate, screen time). Recording the same metric for the same date again replaces the earlier value.",
    schema: recordInput,
    async execute(input, { metrics, today, pluginConfig, log }) {
      const readings = input.metrics.map((m) => ({
        ...m,
        date: m.date ?? today,
        source: pluginConfig?.pluginName ?? "conversation",
        sourcePluginId: pluginConfig?.id,
      }));
      const result = await metrics.record(readings);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was recorded", readings.length);
      const lines = result.value.entries.map(
        (e) => `recorded ${e.metric} ${e.date}: ${e.value}${e.unit ? ` ${e.unit}` : ""}`,
      );
      return report(lines, result.value.recorded);
    },
  }),
  defineTool({
    name: "delete_metrics",
    description:
      "Delete recorded metric entries across all sources for a given name and date. Call only when the user asks to remove a recorded metric value.",
    schema: deleteInput,
    async execute(input, { metrics, log }) {
      const result = await metrics.deleteMetrics(input.metrics);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was deleted", input.metrics.length);
      const lines = result.value.map(({ metric, date, deleted }) => {
        if (deleted === 0) return `not found: ${metric} ${date}`;
        if (deleted === 1) return `deleted ${metric} ${date}`;
        return `deleted ${metric} ${date} across ${deleted} sources`;
      });
      const changed = R.sumBy(result.value, (entry) => entry.deleted);
      const failed = result.value.filter((entry) => entry.deleted === 0).length;
      return report(lines, changed, failed);
    },
  }),
];
