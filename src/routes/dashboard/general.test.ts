import { afterEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { okAsync } from "neverthrow";
import cron from "node-cron";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import { startApp } from "../../../tests/harness/index.ts";
import { registerPluginCrons } from "../../cron-runner.ts";
import { CronLogState } from "../../domains/cron-log/schema.ts";
import { appError } from "../../errors.ts";
import type { HonoEnv, Plugin } from "../../types/index.ts";
import { makeDashboardRoutes } from "./index.tsx";

describe("general settings page", () => {
  it("uses a newly saved model and timezone straight away", async () => {
    await using app = await startApp({ claude: ["Hello."] });
    await app.db
      .insertInto("cronLog")
      .values({
        jobName: "ticktick-sync",
        state: CronLogState.OK,
        createdAt: "2026-01-01 06:00:00",
      })
      .execute();

    const changes = { ANTHROPIC_MODEL: "claude-sonnet-5-5", TIMEZONE: "Asia/Tokyo" };
    expect(await app.dashboard.saveGeneral(changes)).toBe("saved");
    await app.send("Hi");

    expect(app.requests[0].model).toBe("claude-sonnet-5-5");
    expect(await app.dashboard.view("cron-logs")).toContain("2026-01-01 15:00");
  });

  it("prefers saved settings over the environment at startup", async () => {
    await using app = await startApp({
      claude: ["Hello."],
      settings: { app: { ANTHROPIC_MODEL: "claude-opus-5-5", TIMEZONE: "Asia/Tokyo" } },
    });

    await app.send("Hi");

    expect(app.requests[0].model).toBe("claude-opus-5-5");
  });

  it("keeps a model that is not in the list when only the timezone changes", async () => {
    await using app = await startApp({
      claude: ["Hello."],
      config: { ANTHROPIC_MODEL: "claude-haiku-4-5" },
    });

    await app.dashboard.saveGeneral({ TIMEZONE: "Asia/Tokyo" });
    await app.send("Hi");

    expect(app.requests[0].model).toBe("claude-haiku-4-5");
  });

  it("shows each job's latest run, and whether it is enabled", async () => {
    await using app = await startApp();
    await app.dashboard.save("telegram", { "telegram-send-daily-briefing-enabled": false });
    await app.db
      .insertInto("cronLog")
      .values([
        { jobName: "ticktick-sync", state: CronLogState.OK, result: '{"synced":25}' },
        {
          jobName: "ticktick-sync",
          state: CronLogState.ERROR,
          error: JSON.stringify(appError("plugin", "Token refresh failed")),
        },
      ])
      .execute();

    const rows = (await app.dashboard.view("general")).split("<tr>");
    const row = (job: string) => rows.find((r) => r.includes(`<td>${job}</td>`));

    expect(row("ticktick-sync")).toContain("Token refresh failed");
    expect(row("ticktick-sync")).not.toContain("synced");
    expect(row("telegram-send-daily-briefing")).toContain("<td>no</td><td>never</td>");
  });

  describe("with crons on", () => {
    afterEach(() => cron.getTasks().forEach((task) => task.destroy()));

    it("moves scheduled jobs to the new timezone", async () => {
      await using harness = await createTestHarness();
      const plugin: Plugin = {
        name: "test-plugin",
        cronJobs: [{ name: "morning-job", schedule: "0 9 * * *", run: () => okAsync(null) }],
      };
      await registerPluginCrons(plugin, harness.container);
      const app = new Hono<HonoEnv>();
      app.use("*", (c, next) => {
        c.set("container", harness.container);
        return next();
      });
      app.route("/", makeDashboardRoutes([plugin]));

      await app.request("/general", {
        method: "POST",
        body: new URLSearchParams({ ANTHROPIC_MODEL: "claude-haiku-5-5", TIMEZONE: "Asia/Tokyo" }),
      });

      const tasks = [...cron.getTasks().values()].filter((task) => task.name === "morning-job");
      expect(tasks.map((task) => task.getNextRun()?.getUTCHours())).toEqual([0]);
    });
  });
});
