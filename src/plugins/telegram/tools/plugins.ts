import { Result } from "neverthrow";
import * as R from "remeda";
import * as z from "zod";
import { extractFieldsFromSchema, type FieldInfo } from "../../../services/config-schema.ts";
import type { PluginCatalog } from "../../../types/index.ts";
import { databaseFailure, defineTool, failure } from "./define.ts";

type Settings = Record<string, unknown>;
type StoredConfig = { enabled: boolean; settings: Settings | null };
type CatalogPlugin = PluginCatalog[number];

const FALLBACK_SCHEDULE = "0 0 * * *";
const SHOWN_TYPES: readonly string[] = ["text", "number", "boolean", "enum", "cron", "textarea"];
const VALUE_LIMIT = 200;
const DETAIL_TEXT_LIMIT = 500;

const input = z.strictObject({
  name: z.string().min(1).optional().describe("Plugin name, to show only that plugin in detail"),
});

const parseSettings = Result.fromThrowable(
  (json: string): Settings | null => {
    const value: unknown = JSON.parse(json);
    return R.isPlainObject(value) ? value : null;
  },
  () => null,
);

const toStored = (row: { config: string; enabled: boolean }): StoredConfig => ({
  enabled: row.enabled,
  settings: parseSettings(row.config).unwrapOr(null),
});

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}... (truncated)` : text;

const yesNo = (value: boolean) => (value ? "yes" : "no");

const present = (value: unknown) => value !== undefined && value !== null && value !== "";

const scalar = (value: unknown) =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? clip(String(value), VALUE_LIMIT)
    : "set (value not shown)";

const textareaLine = (value: unknown, isDefault: boolean, detailed: boolean) => {
  const text = typeof value === "string" ? value : "";
  const label = `${isDefault ? "default" : "customized"}, ${text.length} chars`;
  return detailed ? `${label}: ${JSON.stringify(clip(text, DETAIL_TEXT_LIMIT))}` : label;
};

const fieldValue = (field: FieldInfo, settings: Settings, detailed: boolean) => {
  const stored = settings[field.key];
  if (field.type === "secret") return present(stored) ? "set" : "not set";
  const isStored = present(stored);
  const value = isStored ? stored : field.defaultValue;
  if (!present(value)) return "not set";
  if (field.type === "textarea") return textareaLine(value, !isStored, detailed);
  return isStored ? scalar(value) : `${scalar(value)} (default)`;
};

const safeFields = Result.fromThrowable(
  (plugin: CatalogPlugin) =>
    plugin.configSchema ? extractFieldsFromSchema(plugin.configSchema) : [],
  () => null,
);

const safeJobs = Result.fromThrowable(
  (plugin: CatalogPlugin, settings: Settings) =>
    typeof plugin.cronJobs === "function" ? plugin.cronJobs(settings) : (plugin.cronJobs ?? []),
  () => null,
);

const jobLines = (plugin: CatalogPlugin, settings: Settings) =>
  safeJobs(plugin, settings).match(
    (jobs) =>
      jobs.map(
        (job) =>
          `  cron job ${job.name}: schedule "${job.schedule ?? FALLBACK_SCHEDULE}", job enabled: ${yesNo(settings[`${job.name}-enabled`] !== false)}`,
      ),
    () => ["  cron jobs: unavailable"],
  );

const settingLines = (plugin: CatalogPlugin, settings: Settings, detailed: boolean) =>
  safeFields(plugin).match(
    (fields) => {
      const jobs = safeJobs(plugin, settings).unwrapOr([]);
      const scheduleKeys = new Set(jobs.map((job) => `${job.name}-schedule`));
      return fields
        .filter((f) => SHOWN_TYPES.includes(f.type) || f.type === "secret")
        .filter((f) => !(f.type === "cron" && scheduleKeys.has(f.key)))
        .map((f) => `  setting ${f.key}: ${fieldValue(f, settings, detailed)}`);
    },
    () => ["  settings: unavailable"],
  );

const describePlugin = (
  plugin: CatalogPlugin,
  stored: StoredConfig | undefined,
  detailed: boolean,
) => {
  const header = `${plugin.name}${plugin.displayName ? ` (${plugin.displayName})` : ""}`;
  if (!stored) {
    return [
      `${header}: not configured`,
      ...(plugin.oauth ? ["  oauth connected: no"] : []),
      ...jobLines(plugin, {}),
      ...settingLines(plugin, {}, detailed),
    ];
  }
  const status = `${header}: configured, plugin enabled flag: ${yesNo(stored.enabled)}`;
  if (!stored.settings) {
    return [
      status,
      ...(plugin.oauth ? ["  oauth connected: unknown"] : []),
      "  settings: unreadable, stored config is not a readable object",
    ];
  }
  const { settings } = stored;
  return [
    status,
    ...(plugin.oauth ? [`  oauth connected: ${yesNo(present(settings.accessToken))}`] : []),
    ...jobLines(plugin, settings),
    ...settingLines(plugin, settings, detailed),
  ];
};

export const pluginTools = [
  defineTool({
    name: "list_plugins",
    description:
      "List installed plugins/integrations with their setup: whether each is configured, the plugin enabled flag, OAuth connected status, cron jobs (schedule and per-job enabled flag) and settings. Call when the user asks what plugins or integrations are installed, set up or enabled, or how they are configured. Secrets and tokens are redacted: secrets show only as set/not set. Cron jobs are scheduled according to the per-job enabled flag only; the plugin enabled flag does not control scheduling. Pass name to see one plugin in detail (long prompt texts shown in part).",
    schema: input,
    readOnly: true,
    async execute({ name }, { catalog, plugins, log }) {
      const names = catalog.map((p) => p.name);
      if (name !== undefined && !names.includes(name))
        return failure(`unknown plugin "${name}", installed plugins: ${names.join(", ")}`);
      const result = await plugins.listConfigs();
      if (result.isErr()) return databaseFailure(log, result.error, "could not list plugins", 0);
      const storedByName = new Map(result.value.map((row) => [row.pluginName, toStored(row)]));
      const selected = catalog.filter((p) => name === undefined || p.name === name);
      const content = selected
        .map((p) => describePlugin(p, storedByName.get(p.name), name !== undefined).join("\n"))
        .join("\n\n");
      return { content, saved: 0, failed: 0 };
    },
  }),
];
