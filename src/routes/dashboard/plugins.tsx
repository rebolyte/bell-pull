import { Hono } from "hono";
import cron from "node-cron";
import type { HonoEnv, Plugin } from "../../types/index.ts";
import type { FieldInfo, PluginInfo } from "../../types/shared.ts";
import { DashboardShell, Layout } from "../components/layout.tsx";
import { CronJobRow, PluginSettings } from "../components/settings/plugin.tsx";
import { extractFieldsFromSchema } from "../../services/config-schema.ts";
import { parseFormToConfig } from "../../utils/form.ts";
import { registerPluginCrons } from "../../cron-runner.ts";
import { CronLogState } from "../../domains/cron-log/schema.ts";

type PluginRoutesEnv = HonoEnv & { Variables: { plugins: Plugin[] } };

const getBaseUrl = (req: Request): string => {
  const url = new URL(req.url);
  return `${url.protocol}//${url.host}`;
};

const getPluginsList = async (
  container: HonoEnv["Variables"]["container"],
  plugins: Plugin[],
  storedConfigs?: Map<string, Record<string, unknown>>,
): Promise<PluginInfo[]> => {
  const configsResult = await container.plugins.listConfigs();
  const configs = configsResult.isOk() ? configsResult.value : [];

  return plugins.map((plugin) => {
    const stored = configs.find((c) => c.pluginName === plugin.name);
    const storedConfig = storedConfigs?.get(plugin.name) ?? {};
    const allFields = plugin.configSchema
      ? extractFieldsFromSchema(plugin.configSchema).filter((field) => field.type !== "hidden")
      : [];
    const jobs =
      typeof plugin.cronJobs === "function"
        ? plugin.cronJobs(storedConfig)
        : (plugin.cronJobs ?? []);

    const cronFieldKeys = new Set<string>();
    const cronJobs = jobs.map((j) => {
      const associatedFieldKeys = new Set(j.fields ?? []);
      associatedFieldKeys.forEach((k) => cronFieldKeys.add(k));
      const associatedFields: FieldInfo[] = allFields.filter((f) => associatedFieldKeys.has(f.key));
      return {
        name: j.name,
        scheduleField: `${j.name}-schedule`,
        schedule: (storedConfig[`${j.name}-schedule`] as string) ?? j.schedule,
        enabled: storedConfig[`${j.name}-enabled`] !== false,
        fields: associatedFields,
      };
    });

    const fields = allFields.filter((f) => f.type !== "cron" && !cronFieldKeys.has(f.key));

    return {
      name: plugin.name,
      displayName: plugin.displayName ?? plugin.name,
      hasOAuth: !!plugin.oauth,
      configured: !!stored,
      fields,
      jsonSchema: null,
      cronJobs: cronJobs.length > 0 ? cronJobs : undefined,
    };
  });
};

async function getOAuthStatus(
  container: HonoEnv["Variables"]["container"],
  pluginName: string,
): Promise<{ connected: boolean; expiresAt?: string }> {
  const result = await container.plugins.getConfig<{
    accessToken?: string;
    tokenExpiresAt?: string;
  }>(pluginName);

  if (result.isErr() || !result.value) {
    return { connected: false };
  }

  const { accessToken, tokenExpiresAt } = result.value.config;
  return {
    connected: !!accessToken,
    expiresAt: tokenExpiresAt,
  };
}

export const makePluginRoutes = (plugins: Plugin[], { enableCrons = true } = {}) => {
  const pluginRoutes = new Hono<PluginRoutesEnv>();

  pluginRoutes.use("*", async (c, next) => {
    c.set("plugins", plugins);
    await next();
  });

  pluginRoutes.get("/:name", async (c) => {
    const name = c.req.param("name");
    const flash = c.req.query("flash");
    const flashMessage = c.req.query("message");
    const container = c.get("container");
    const pluginDefs = c.get("plugins");
    const baseUrl = container.config.PUBLIC_URL ?? getBaseUrl(c.req.raw);

    const plugin = pluginDefs.find((p) => p.name === name);
    if (!plugin) {
      return c.redirect("/dashboard/general?flash=plugin-not-found");
    }

    const [configResult, oauthStatus] = await Promise.all([
      container.plugins.getConfig(name),
      getOAuthStatus(container, name),
    ]);

    const config =
      configResult.isOk() && configResult.value
        ? (configResult.value.config as Record<string, unknown>)
        : {};
    const storedConfigs = new Map([[name, config]]);
    const pluginsList = await getPluginsList(container, pluginDefs, storedConfigs);

    const pluginInfo = pluginsList.find((p) => p.name === name)!;
    const customUI = plugin.settingsUI?.(config, container);

    return c.html(
      <Layout title={`Bell Pull - ${pluginInfo.displayName}`}>
        <DashboardShell plugins={pluginsList} currentPath={`/dashboard/plugins/${name}`}>
          <PluginSettings
            plugin={pluginInfo}
            config={config}
            oauthStatus={oauthStatus}
            baseUrl={baseUrl}
            flash={flash}
            flashMessage={flashMessage}
            customUI={customUI}
          />
        </DashboardShell>
      </Layout>,
    );
  });

  pluginRoutes.post("/:name/config", async (c) => {
    const name = c.req.param("name");
    const container = c.get("container");
    const pluginDefs = c.get("plugins");

    const plugin = pluginDefs.find((p) => p.name === name);
    if (!plugin) {
      return c.redirect(`/dashboard/plugins/${name}?flash=error&message=Plugin+not+found`);
    }

    const formData = await c.req.parseBody();
    const existingResult = await container.plugins.getConfig<Record<string, unknown>>(name);
    const configError = (message: string) =>
      c.redirect(`/dashboard/plugins/${name}?flash=error&message=${encodeURIComponent(message)}`);
    if (existingResult.isErr()) return configError(existingResult.error.message);

    const existing = existingResult.value?.config ?? {};
    const jobs =
      typeof plugin.cronJobs === "function" ? plugin.cronJobs(existing) : (plugin.cronJobs ?? []);
    const cronEnabledFields = Object.fromEntries(
      jobs.map((job) => [`${job.name}-enabled`, formData[`${job.name}-enabled`] === "on"]),
    );
    const disabledFields = new Set(
      jobs
        .filter((job) => !cronEnabledFields[`${job.name}-enabled`])
        .flatMap((job) => [`${job.name}-schedule`, ...(job.fields ?? [])]),
    );
    const fields = plugin.configSchema
      ? extractFieldsFromSchema(plugin.configSchema).filter(
          (field) =>
            field.type !== "hidden" && field.type !== "managed" && !disabledFields.has(field.key),
        )
      : [];
    const config = parseFormToConfig(formData, fields);
    const mergedConfig = { ...existing, ...config, ...cronEnabledFields };

    if (plugin.configSchema) {
      const parseResult = plugin.configSchema.safeParse(mergedConfig);
      if (!parseResult.success) {
        return configError(parseResult.error.issues[0]?.message ?? "Validation failed");
      }
    }

    const updatedJobs =
      typeof plugin.cronJobs === "function" ? plugin.cronJobs(mergedConfig) : jobs;
    const invalidJob = updatedJobs.find(
      (job) => mergedConfig[`${job.name}-enabled`] !== false && !cron.validate(job.schedule),
    );
    if (invalidJob) return configError(`Invalid schedule for ${invalidJob.name}`);

    const result = await container.plugins.setConfig(name, mergedConfig);
    if (result.isErr()) return configError(result.error.message);

    if (enableCrons) await registerPluginCrons(plugin, container);

    return c.redirect(`/dashboard/plugins/${name}?flash=saved`);
  });

  pluginRoutes.post("/:name/cron/:jobName/run", async (c) => {
    const name = c.req.param("name");
    const jobName = c.req.param("jobName");
    const container = c.get("container");
    const pluginDefs = c.get("plugins");

    const plugin = pluginDefs.find((p) => p.name === name);
    if (!plugin) {
      return c.html(
        <CronJobRow
          pluginName={name}
          jobName={jobName}
          status="error"
          message="Plugin not found"
        />,
      );
    }

    const configResult = await container.plugins.getConfig<Record<string, unknown>>(name);
    if (configResult.isErr()) {
      return c.html(
        <CronJobRow
          pluginName={name}
          jobName={jobName}
          status="error"
          message={configResult.error.message}
        />,
      );
    }
    const config = configResult.value?.config ?? {};
    const jobs =
      typeof plugin.cronJobs === "function" ? plugin.cronJobs(config) : (plugin.cronJobs ?? []);
    const job = jobs.find((j) => j.name === jobName);

    if (!job) {
      return c.html(
        <CronJobRow pluginName={name} jobName={jobName} status="error" message="Job not found" />,
      );
    }

    if (config[`${job.name}-enabled`] === false) {
      return c.html(
        <CronJobRow pluginName={name} jobName={jobName} status="error" message="Job is disabled" />,
      );
    }

    const ctx = { name: job.name, schedule: job.schedule };
    const start = performance.now();
    const result = await job.run(container, ctx);
    const durationMs = Math.round(performance.now() - start);

    if (result.isErr()) {
      container.log.error(`Error running ${job.name} job`, {
        error: result.error,
      });
      container.cronLog
        .write({
          jobName: job.name,
          state: CronLogState.ERROR,
          error: JSON.stringify(result.error),
          durationMs,
        })
        .match(
          () => {},
          (e) => container.log.error(`Failed to write cron log`, { error: e }),
        );

      return c.html(
        <CronJobRow
          pluginName={name}
          jobName={jobName}
          status="error"
          message={result.error.message}
        />,
      );
    }

    container.cronLog
      .write({
        jobName: job.name,
        state: CronLogState.OK,
        result: result.value ? JSON.stringify(result.value) : null,
        durationMs,
      })
      .match(
        () => {},
        (e) => container.log.error(`Failed to write cron log`, { error: e }),
      );

    return c.html(<CronJobRow pluginName={name} jobName={jobName} status="success" />);
  });

  return pluginRoutes;
};
