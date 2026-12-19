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

const metricKey = (entry: { metric: string; date: string }) =>
  JSON.stringify([entry.metric, entry.date]);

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
      const entries = R.uniqueBy(readings.toReversed(), metricKey).toReversed();
      const result = await metrics.record(entries);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was recorded", entries.length);
      const lines = entries.map(
        (e) => `recorded ${e.metric} ${e.date}: ${e.value}${e.unit ? ` ${e.unit}` : ""}`,
      );
      return report(lines, result.value.recorded);
    },
  }),
  defineTool({
    name: "delete_metrics",
    description:
      "Delete recorded metric entries. Call when the user asks to remove or discard a recorded metric value. Both the metric name and the date are required.",
    schema: deleteInput,
    async execute(input, { metrics, log }) {
      const targets = R.uniqueBy(input.metrics, metricKey);
      const result = await metrics.deleteMetrics(targets);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was deleted", targets.length);
      const lines = result.value.map(({ metric, date, status }) =>
        status === "deleted" ? `deleted ${metric} ${date}` : `not found: ${metric} ${date}`,
      );
      const changed = result.value.filter((r) => r.status === "deleted").length;
      return report(lines, changed, result.value.length - changed);
    },
  }),
];
