import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import { expect } from "bun:test";
import cron from "node-cron";
import { ResultAsync, okAsync } from "neverthrow";
import { Hono } from "hono";
import * as z from "zod";
import { makePluginRoutes } from "./routes/dashboard/plugins.tsx";
import { cron as cronField, textarea } from "./services/config-schema.ts";
import { registerPluginCrons, scheduleCron } from "./cron-runner.ts";
import type { CronJob, HonoEnv, Plugin } from "./types/index.ts";
import { createTestHarness, type TestHarness } from "../tests/fixtures/container.ts";

const makeFakeJob = (name: string, schedule = "0 9 * * *"): CronJob => ({
  name,
  schedule,
  run: () => ResultAsync.fromSafePromise(Promise.resolve(null)),
});

const makeFakePlugin = (
  overrides: Partial<Plugin<Record<string, unknown>>> = {},
): Plugin<Record<string, unknown>> => ({
  name: "test-plugin",
  cronJobs: [makeFakeJob("test-job")],
  ...overrides,
});

const destroyAllTasks = () => {
  cron.getTasks().forEach((t) => t.destroy());
};

const getCronExpression = (task: unknown): string =>
  (task as { cronExpression: string }).cronExpression;

describe("cron-runner", () => {
  let h: TestHarness;

  beforeAll(async () => {
    h = await createTestHarness();
  });

  afterEach(destroyAllTasks);
  afterAll(() => h.cleanup());

  describe("scheduleCron", () => {
    it("replaces existing task with same name", () => {
      scheduleCron(makeFakeJob("dedup-job", "0 9 * * *"), h.container);
      scheduleCron(makeFakeJob("dedup-job", "0 7 * * *"), h.container);

      const tasks = [...cron.getTasks().values()];
      const matching = tasks.filter((t) => t.name === "dedup-job");
      expect(matching).toHaveLength(1);
      expect(getCronExpression(matching[0])).toBe("0 7 * * *");
    });
  });

  describe("registerPluginCrons", () => {
    it("reads config from DB and schedules jobs", async () => {
      const plugin = makeFakePlugin({
        cronJobs: (config: Record<string, unknown>) => [
          makeFakeJob("dynamic-job", (config["dynamic-job-schedule"] as string) ?? "0 12 * * *"),
        ],
      });

      await registerPluginCrons(plugin, h.container);

      const tasks = [...cron.getTasks().values()];
      const matching = tasks.filter((t) => t.name === "dynamic-job");
      expect(matching).toHaveLength(1);
      expect(getCronExpression(matching[0])).toBe("0 12 * * *");
    });

    it("updates cron schedule when config changes", async () => {
      const plugin = makeFakePlugin({
        name: "schedule-plugin",
        cronJobs: (config: Record<string, unknown>) => [
          makeFakeJob("briefing", (config["briefing-schedule"] as string) ?? "0 9 * * *"),
        ],
      });

      await registerPluginCrons(plugin, h.container);
      const before = [...cron.getTasks().values()].find((t) => t.name === "briefing");
      expect(getCronExpression(before)).toBe("0 9 * * *");

      await h.container.plugins.setConfig("schedule-plugin", {
        "briefing-schedule": "0 7 * * *",
      });
      await registerPluginCrons(plugin, h.container);

      const after = [...cron.getTasks().values()].find((t) => t.name === "briefing");
      expect(getCronExpression(after)).toBe("0 7 * * *");
    });
  });

  it("toggles jobs independently from the dashboard and keeps their settings", async () => {
    const configSchema = z.object({
      "dashboard-job-schedule": cronField(z.string().default("0 9 * * *")),
      "other-job-schedule": cronField(z.string().default("0 10 * * *")),
      prompt: textarea(z.string()),
    });
    const plugin: Plugin<unknown> = {
      name: "dashboard-plugin",
      configSchema,
      cronJobs: (rawConfig) => {
        const config = rawConfig as Partial<z.infer<typeof configSchema>>;
        return [
          {
            ...makeFakeJob("dashboard-job", config["dashboard-job-schedule"]),
            fields: ["prompt"],
            run: () => okAsync(null),
          },
          makeFakeJob("other-job", config["other-job-schedule"] ?? "0 10 * * *"),
        ];
      },
    };
    const legacy = { "dashboard-job-schedule": "0 7 * * *", prompt: "Saved prompt" };
    await h.container.plugins.setConfig(plugin.name, legacy, false);
    const app = new Hono<HonoEnv>();
    app.use("*", (c, next) => {
      c.set("container", h.container);
      return next();
    });
    app.route("/", makePluginRoutes([plugin]));
    const request = (path: string, form: Record<string, string> = {}) =>
      app.request(`/${plugin.name}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
      });
    const getTask = (name: string) =>
      [...cron.getTasks().values()].find((task) => task.name === name);

    await registerPluginCrons(plugin, h.container);
    expect(getCronExpression(getTask("dashboard-job"))).toBe(legacy["dashboard-job-schedule"]);

    const disable = await request("/config", { "other-job-enabled": "on" });
    expect(disable.headers.get("Location")).toEndWith("?flash=saved");
    expect(getTask("dashboard-job")).toBeUndefined();
    expect(getTask("other-job")).toBeDefined();
    const stored = (await h.container.plugins.getConfig(plugin.name))._unsafeUnwrap();
    expect(stored?.config).toEqual({
      ...legacy,
      "dashboard-job-enabled": false,
      "other-job-enabled": true,
    });
    const settings = await app.request(`/${plugin.name}`);
    expect(await settings.text()).toContain('class="cron-job-fieldset full-width" disabled=""');
    const manual = await request("/cron/dashboard-job/run");
    expect(await manual.text()).toContain("Job is disabled");

    const enable = await request("/config", {
      "dashboard-job-enabled": "on",
      "other-job-enabled": "on",
    });
    expect(enable.headers.get("Location")).toEndWith("?flash=saved");
    expect(getCronExpression(getTask("dashboard-job"))).toBe(legacy["dashboard-job-schedule"]);
  });

  it("schedules nothing when saving settings with crons off", async () => {
    const plugin = makeFakePlugin({ name: "quiet-plugin", cronJobs: [makeFakeJob("quiet-job")] });
    const app = new Hono<HonoEnv>();
    app.use("*", (c, next) => {
      c.set("container", h.container);
      return next();
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    app.route("/", makePluginRoutes([plugin as Plugin<any>], { enableCrons: false }));

    const saved = await app.request(`/${plugin.name}/config`, {
      method: "POST",
      body: new URLSearchParams({ "quiet-job-enabled": "on" }),
    });
    expect(saved.headers.get("Location")).toEndWith("?flash=saved");

    const { PluginsRpcService } = await import("./services/plugins-rpc.ts");
    // oxlint-disable-next-line typescript/no-explicit-any
    const rpc = new PluginsRpcService(h.container, [plugin as Plugin<any>], false);
    expect((await rpc.setPluginConfig(plugin.name, {})).success).toBe(true);

    expect([...cron.getTasks().values()].some((task) => task.name === "quiet-job")).toBe(false);
  });

  describe("setPluginConfig RPC triggers reregistration", () => {
    it("updates cron schedule via RPC", async () => {
      const plugin = makeFakePlugin({
        name: "rpc-plugin",
        cronJobs: (config: Record<string, unknown>) => [
          makeFakeJob("rpc-job", (config["rpc-job-schedule"] as string) ?? "0 9 * * *"),
        ],
      });

      await registerPluginCrons(plugin, h.container);

      const { PluginsRpcService } = await import("./services/plugins-rpc.ts");
      // oxlint-disable-next-line typescript/no-explicit-any
      const rpc = new PluginsRpcService(h.container, [plugin as Plugin<any>]);
      const result = await rpc.setPluginConfig("rpc-plugin", {
        "rpc-job-schedule": "30 6 * * *",
      });
      expect(result.success).toBe(true);

      const task = [...cron.getTasks().values()].find((t) => t.name === "rpc-job");
      expect(getCronExpression(task)).toBe("30 6 * * *");
    });
  });
});
