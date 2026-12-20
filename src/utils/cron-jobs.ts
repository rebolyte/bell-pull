import type { PluginCatalog } from "../types/index.ts";

export const describeCronJobs = (
  { cronJobs = [] }: PluginCatalog[number],
  settings: Record<string, unknown>,
) =>
  (typeof cronJobs === "function" ? cronJobs(settings) : cronJobs).map(({ name, schedule }) => ({
    name,
    schedule,
    enabled: settings[`${name}-enabled`] !== false,
  }));
