import * as z from "zod";
import {
  extractFieldsFromSchema,
  type FieldInfo,
  type FieldType,
} from "../../../services/config-schema.ts";
import type { PluginCatalog } from "../../../types/index.ts";
import { clip } from "../../../utils/string.ts";
import { databaseFailure, defineTool, failure } from "./define.ts";

type InstalledPlugin = PluginCatalog[number];
type Settings = Record<string, unknown>;
type Stored = { enabled: boolean; settings: Settings };

const VISIBLE_TYPES: FieldType[] = ["text", "number", "boolean", "enum", "textarea", "secret"];
const MAX_VALUE_LENGTH = 200;
const MAX_PROMPT_LENGTH = 500;

const input = z.strictObject({
  name: z.string().min(1).optional().describe("Plugin name, to show only that plugin in detail"),
});

export const pluginTools = [
  defineTool({
    name: "list_plugins",
    description:
      "List installed plugins with their setup: whether each is configured, the plugin enabled flag, OAuth status, cron jobs and settings. Call when the user asks which plugins or integrations are installed, set up or enabled, or how they are configured. Secrets show only as set/not set. Only the per-job enabled flag controls whether a cron job is scheduled; the plugin enabled flag does not. Pass name to see one plugin in detail, including the start of long prompts.",
    schema: input,
    readOnly: true,
    async execute({ name }, { catalog, plugins, log }) {
      const selected = name ? catalog.filter((plugin) => plugin.name === name) : catalog;
      if (!selected.length) {
        const installed = catalog.map((plugin) => plugin.name).join(", ");
        return failure(`unknown plugin "${name}", installed plugins: ${installed}`);
      }

      const configs = await plugins.listConfigs();
      if (configs.isErr()) return databaseFailure(log, configs.error, "could not list plugins", 0);

      const storedByName = new Map(
        configs.value.map(({ pluginName, enabled, config }) => [
          pluginName,
          { enabled, settings: JSON.parse(config) as Settings },
        ]),
      );
      const content = selected
        .map((plugin) => describePlugin(plugin, storedByName.get(plugin.name), name !== undefined))
        .join("\n\n");
      return { content, saved: 0, failed: 0 };
    },
  }),
];

function describePlugin(plugin: InstalledPlugin, stored: Stored | undefined, detailed: boolean) {
  const settings = stored?.settings ?? {};
  const title = plugin.displayName ? `${plugin.name} (${plugin.displayName})` : plugin.name;
  const status = stored
    ? `configured, plugin enabled flag: ${yesNo(stored.enabled)}`
    : "not configured";
  return [
    `${title}: ${status}`,
    ...(plugin.oauth ? [`  oauth connected: ${yesNo(Boolean(settings.accessToken))}`] : []),
    ...describeJobs(plugin, settings),
    ...describeSettings(plugin, settings, detailed),
  ].join("\n");
}

function describeJobs({ cronJobs = [] }: InstalledPlugin, settings: Settings) {
  const jobs = typeof cronJobs === "function" ? cronJobs(settings) : cronJobs;
  return jobs.map(({ name, schedule }) => {
    const enabled = settings[`${name}-enabled`] !== false;
    return `  cron job ${name}: schedule "${schedule}", job enabled: ${yesNo(enabled)}`;
  });
}

function describeSettings(
  { configSchema }: InstalledPlugin,
  settings: Settings,
  detailed: boolean,
) {
  if (!configSchema) return [];
  return extractFieldsFromSchema(configSchema)
    .filter((field) => VISIBLE_TYPES.includes(field.type))
    .map(
      (field) => `  setting ${field.key}: ${describeValue(field, settings[field.key], detailed)}`,
    );
}

function describeValue({ type, defaultValue }: FieldInfo, stored: unknown, detailed: boolean) {
  if (type === "secret") return stored ? "set" : "not set";

  const value = stored ?? defaultValue;
  if (value === undefined) return "not set";

  const text = withUnixLineEndings(String(value));
  const isDefault = text === String(defaultValue);
  if (type !== "textarea") return `${clip(text, MAX_VALUE_LENGTH)}${isDefault ? " (default)" : ""}`;

  const summary = `${isDefault ? "default" : "customized"}, ${text.length} chars`;
  return detailed ? `${summary}: ${JSON.stringify(clip(text, MAX_PROMPT_LENGTH))}` : summary;
}

function withUnixLineEndings(text: string) {
  return text.replaceAll("\r\n", "\n");
}

function yesNo(value: boolean) {
  return value ? "yes" : "no";
}
