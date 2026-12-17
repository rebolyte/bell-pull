import * as z from "@zod/zod";
import { errAsync, okAsync } from "neverthrow";
import type { Deps, Plugin } from "../../types/index.ts";
import { appError } from "../../errors.ts";
import { secret } from "../../services/config-schema.ts";
import type { MetricEntry } from "../../domains/metrics/schema.ts";

const NAME = "apple-health";

const configSchema = z.object({
  apiKey: secret(z.string().min(1)),
});

type AppleHealthConfig = z.infer<typeof configSchema>;

const sleepStageSchema = z.object({
  duration: z.number(),
  stage: z.string(),
  start: z.string(),
  end: z.string(),
});

type SleepStage = z.infer<typeof sleepStageSchema>;

const healthPayloadSchema = z.object({
  date: z.string(),
  data: z.object({
    steps: z.number().optional(),
    activeEnergy: z.number().optional(),
    exerciseMinutes: z.number().optional(),
    standMinutes: z.number().optional(),
    sleep: z.string().optional(),
  }),
});

type HealthPayload = z.infer<typeof healthPayloadSchema>;

type SleepSummary = {
  totalMin: number;
  coreMin: number;
  deepMin: number;
  remMin: number;
  awakeMin: number;
};

const parseSleepStages = (raw: string): SleepStage[] =>
  raw
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((line) => {
      const r = sleepStageSchema.safeParse(JSON.parse(line));
      return r.success ? [r.data] : [];
    });

const summarizeSleep = (stages: SleepStage[]): SleepSummary => {
  const byStage = (s: string) =>
    stages.filter((e) => e.stage === s).reduce((a, e) => a + e.duration, 0);
  const coreMin = byStage("Core");
  const deepMin = byStage("Deep");
  const remMin = byStage("REM");
  const awakeMin = byStage("Awake");
  return {
    totalMin: coreMin + deepMin + remMin,
    coreMin,
    deepMin,
    remMin,
    awakeMin,
  };
};

const formatHealthSummary = (
  data: HealthPayload["data"],
  sleep: SleepSummary | null,
): string => {
  const parts: string[] = [];

  if (data.steps) parts.push(`${data.steps.toLocaleString()} steps`);
  if (data.activeEnergy)
    parts.push(`${Math.round(data.activeEnergy)} active cal`);
  if (data.exerciseMinutes) parts.push(`${data.exerciseMinutes} min exercise`);
  if (data.standMinutes) parts.push(`${data.standMinutes} min standing`);
  if (sleep) {
    const hrs = (sleep.totalMin / 60).toFixed(1);
    parts.push(
      `${hrs}h sleep (core ${sleep.coreMin}m, deep ${sleep.deepMin}m, REM ${sleep.remMin}m, awake ${sleep.awakeMin}m)`,
    );
  }

  return parts.length > 0 ? `Health: ${parts.join(", ")}` : "Health: no data";
};

const toMetricEntries = (
  data: HealthPayload["data"],
  sleep: SleepSummary | null,
  date: string,
  pluginId?: number,
): MetricEntry[] => {
  const e = (
    metric: string,
    value: number | undefined,
    unit: string,
  ): MetricEntry | null =>
    value != null
      ? { date, metric, value, unit, source: NAME, sourcePluginId: pluginId }
      : null;

  return [
    e("steps", data.steps, "count"),
    e("active_energy", data.activeEnergy, "cal"),
    e("exercise_min", data.exerciseMinutes, "min"),
    e("stand_min", data.standMinutes, "min"),
    ...(sleep
      ? [
          e("sleep_total_min", sleep.totalMin, "min"),
          e("sleep_core_min", sleep.coreMin, "min"),
          e("sleep_deep_min", sleep.deepMin, "min"),
          e("sleep_rem_min", sleep.remMin, "min"),
          e("sleep_awake_min", sleep.awakeMin, "min"),
        ]
      : []),
  ].filter((x): x is MetricEntry => x !== null);
};

type PluginDeps = Deps<"log" | "memory" | "metrics" | "plugins">;

export const appleHealthPlugin: Plugin<AppleHealthConfig, PluginDeps> = {
  name: NAME,
  displayName: "Apple Health",
  configSchema,
  init: (apps, container) => {
    const { log, memory, metrics, plugins } = container;

    apps.public.post(`/api/plugins/${NAME}/ingest`, async (c) => {
      const apiKey = c.req.header("x-api-key");
      const body = await c.req.json();

      log.info`[${NAME}] Ingesting health data: ${JSON.stringify(body)}`;

      return plugins
        .requireConfig(NAME, configSchema)
        .andThen((pluginConfig) => {
          if (!pluginConfig) {
            log.error`[${NAME}] Plugin not configured`;
            return errAsync(appError("plugin", "Plugin not configured", 500));
          }
          if (!apiKey || apiKey !== pluginConfig.config.apiKey) {
            log.error`[${NAME}] Unauthorized`;
            return errAsync(appError("validation", "Unauthorized"));
          }
          return okAsync(pluginConfig);
        })
        .andThen((pluginConfig) => {
          const parseResult = healthPayloadSchema.safeParse(body);
          if (!parseResult.success) {
            log.error`[${NAME}] Invalid payload: ${JSON.stringify(parseResult.error)}`;
            return errAsync(appError("validation", "Invalid payload", 400));
          }
          log.info`[${NAME}] Valid payload: ${JSON.stringify(parseResult.data)}`;
          return okAsync({ pluginConfig, payload: parseResult.data });
        })
        .andThen(({ pluginConfig, payload }) => {
          const date = payload.date;
          const sleep = payload.data.sleep
            ? summarizeSleep(parseSleepStages(payload.data.sleep))
            : null;
          const summary = formatHealthSummary(payload.data, sleep);

          const metricEntries = toMetricEntries(
            payload.data,
            sleep,
            date,
            pluginConfig.id,
          );

          return memory
            .updateMemories(
              {
                memories: [
                  {
                    date,
                    text: summary,
                    original: JSON.stringify(payload.data),
                  },
                ],
                editMemories: [],
                deleteMemories: [],
              },
              pluginConfig,
            )
            .andThen(() => metrics.record(metricEntries))
            .map(() => ({ date, summary }));
        })
        .match(
          ({ date, summary }) => {
            log.info`[${NAME}] Stored health data for ${date}`;
            return c.json({ success: true, date, summary });
          },
          (error) => {
            log.error`[${NAME}] ${error.message}`;
            const status = error.message === "Unauthorized" ? 401 : 500;
            return c.json({ error: error.message }, status as 401 | 500);
          },
        );
    });
  },
  settingsUI: () => (
    <div class="custom-section">
      <h3>iOS Shortcut Setup</h3>
      <p>
        POST health data to <code>/api/plugins/apple-health/ingest</code> with
        header <code>x-api-key</code> set to your API key.
      </p>
      <details>
        <summary>Example payload</summary>
        <pre>{`{
  "date": "2024-01-15",
  "data": {
    "steps": 8500,
    "activeEnergy": 450,
    "exerciseMinutes": 30,
    "standMinutes": 120,
    "sleep": "{\\"duration\\":360,\\"stage\\":\\"Core\\",\\"start\\":\\"...\\",\\"end\\":\\"...\\"}"
  }
}`}</pre>
      </details>
    </div>
  ),
};
