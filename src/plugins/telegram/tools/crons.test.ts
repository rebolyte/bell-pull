import { describe, expect, it } from "bun:test";
import { createTestHarness } from "../../../../tests/fixtures/container.ts";
import { CronLogState } from "../../../domains/cron-log/schema.ts";
import { appError } from "../../../errors.ts";
import { cronTools } from "./crons.ts";

type Run = { jobName: string; createdAt: string; error?: string };

const listRuns = async (runs: Run[], input = {}, timezone = "UTC") => {
  await using harness = await createTestHarness();
  const { container } = harness;
  const rows = runs.map((run) => ({
    ...run,
    state: run.error ? CronLogState.ERROR : CronLogState.OK,
    durationMs: 5,
  }));
  await container.db.insertInto("cronLog").values(rows).execute();
  const context = { ...container, today: "2026-01-01", timezone };
  return (await cronTools[0].run(input, context)).content.split("\n");
};

const weatherError = JSON.stringify(
  appError(
    "plugin",
    "Weather fetch failed",
    new Error("GET https://api.example.com/?appid=LEAK", { cause: new Error("token LEAK") }),
  ),
);

describe("list_cron_runs", () => {
  it("explains a failure without exposing the API key in its cause", async () => {
    const lines = await listRuns([
      { jobName: "weather", createdAt: "2026-01-01 06:00:00", error: weatherError },
    ]);

    expect(lines).toEqual(["2026-01-01 06:00 | weather | failed | 5ms | Weather fetch failed"]);
  });

  it("finds an old failure behind newer successes", async () => {
    const lines = await listRuns(
      [
        { jobName: "weather", createdAt: "2026-01-01 06:00:00", error: weatherError },
        { jobName: "weather", createdAt: "2026-01-02 06:00:00" },
        { jobName: "weather", createdAt: "2026-01-03 06:00:00" },
      ],
      { failed_only: true, limit: 1 },
    );

    expect(lines).toEqual([expect.stringContaining("2026-01-01 06:00 | weather | failed")]);
  });

  it("lists newest first in the user's timezone", async () => {
    const lines = await listRuns(
      [
        { jobName: "briefing", createdAt: "2026-07-01 13:00:00" },
        { jobName: "weather", createdAt: "2026-07-02 03:30:00" },
      ],
      {},
      "America/New_York",
    );

    expect(lines).toEqual([
      expect.stringContaining("2026-07-01 23:30 | weather | ok"),
      expect.stringContaining("2026-07-01 09:00 | briefing | ok"),
    ]);
  });

  it("does not return the whole log for a negative limit", async () => {
    const lines = await listRuns(
      [
        { jobName: "old", createdAt: "2026-01-01 06:00:00" },
        { jobName: "new", createdAt: "2026-01-02 06:00:00" },
      ],
      { limit: -1 },
    );

    expect(lines).toEqual([expect.stringContaining("new")]);
  });
});
