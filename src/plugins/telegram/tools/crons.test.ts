import { describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import { createTestHarness } from "../../../../tests/fixtures/container.ts";
import { appError } from "../../../errors.ts";
import { CronLogState } from "../../../domains/cron-log/schema.ts";
import { cronTools } from "./crons.ts";

const [tool] = cronTools;

type Row = {
  jobName: string;
  state?: number;
  result?: string | null;
  error?: string | null;
  durationMs?: number | null;
  createdAt: string;
};

const setup = async (rows: Row[] = [], timezone = "UTC") => {
  const h = await createTestHarness();
  for (const row of rows)
    await h.container.db
      .insertInto("cronLog")
      .values({ state: CronLogState.OK, result: null, error: null, durationMs: null, ...row })
      .execute();
  const context = { ...h.container, today: "2026-01-01", timezone };
  const run = (input: unknown, ctx = context) => tool.run(input, ctx);
  return { h, context, run };
};

const failedRow = (error: string, createdAt = "2026-01-01 10:00:00"): Row => ({
  jobName: "sync",
  state: CronLogState.ERROR,
  error,
  durationMs: 5,
  createdAt,
});

describe("list_cron_runs", () => {
  it("is read-only and described", () => {
    expect(tool.definition.name).toBe("list_cron_runs");
    expect(tool.definition.description).toContain("list_plugins");
  });

  it("lists most recent first, newest id first on same-second ties", async () => {
    const { h, run } = await setup([
      { jobName: "old", createdAt: "2026-01-01 08:00:00" },
      { jobName: "tieA", createdAt: "2026-01-01 09:00:00" },
      { jobName: "tieB", createdAt: "2026-01-01 09:00:00" },
    ]);
    await using _ = h;
    const { content, saved, failed } = await run({});
    expect(content.split("\n").map((l) => l.match(/ (old|tieA|tieB) /)?.[1])).toEqual([
      "tieB",
      "tieA",
      "old",
    ]);
    expect({ saved, failed }).toEqual({ saved: 0, failed: 0 });
  });

  it("converts UTC created_at to the configured timezone", async () => {
    const { h, run } = await setup(
      [{ jobName: "brief", createdAt: "2026-07-01 22:30:00", durationMs: 1200 }],
      "Australia/Sydney",
    );
    await using _ = h;
    const { content } = await run({});
    expect(content).toContain("2026-07-02 08:30");
    expect(content).toContain("brief");
    expect(content).toContain("ok");
    expect(content).toContain("1.2s");
  });

  it("filters by exact job name", async () => {
    const { h, run } = await setup([
      { jobName: "a", createdAt: "2026-01-01 08:00:00" },
      { jobName: "ab", createdAt: "2026-01-01 09:00:00" },
    ]);
    await using _ = h;
    const { content } = await run({ job_name: "a" });
    expect(content.split("\n")).toHaveLength(1);
    expect(content).toMatch(/ a /);
    expect(content).not.toContain(" ab ");
  });

  it("applies failed_only before the limit", async () => {
    const { h, run } = await setup([
      failedRow('{"message":"boom"}', "2026-01-01 01:00:00"),
      { jobName: "x", createdAt: "2026-01-01 02:00:00" },
      { jobName: "x", createdAt: "2026-01-01 03:00:00" },
      { jobName: "x", createdAt: "2026-01-01 04:00:00" },
    ]);
    await using _ = h;
    const { content } = await run({ failed_only: true, limit: 2 });
    expect(content.split("\n")).toHaveLength(1);
    expect(content).toContain("failed");
    expect(content).toContain("boom");
  });

  it("clamps limit to 1..50 and defaults to 20", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      jobName: "j",
      createdAt: `2026-01-01 00:00:${String(i).padStart(2, "0")}`,
    }));
    const { h, run } = await setup(rows);
    await using _ = h;
    const lines = async (input: unknown) => (await run(input)).content.split("\n").length;
    expect(await lines({})).toBe(20);
    expect(await lines({ limit: 0 })).toBe(1);
    expect(await lines({ limit: -5 })).toBe(1);
    expect(await lines({ limit: 500 })).toBe(50);
  });

  it("formats ok results truncated and failed messages", async () => {
    const long = JSON.stringify({ text: "r".repeat(500) });
    const { h, run } = await setup([
      { jobName: "okjob", result: long, createdAt: "2026-01-01 08:00:00" },
      failedRow(
        JSON.stringify({ name: "AppError.llm", message: "API down" }),
        "2026-01-01 09:00:00",
      ),
    ]);
    await using _ = h;
    const { content } = await run({});
    const [failedLine, okLine] = content.split("\n");
    expect(failedLine).toContain("failed");
    expect(failedLine).toContain("API down");
    expect(okLine).toContain("ok");
    expect(okLine).toContain("r".repeat(100));
    expect(okLine).not.toContain("r".repeat(300));
  });

  it("never leaks nested cause or stack from stored errors", async () => {
    const stored = JSON.stringify({
      message: "fetch failed",
      stack: "at secret-stack-frame",
      cause: { message: "GET https://api.example.com/?key=SECRETKEY123", cause: { token: "tok" } },
    });
    const { h, run } = await setup([failedRow(stored)]);
    await using _ = h;
    const { content } = await run({});
    expect(content).toContain("fetch failed");
    expect(content).not.toContain("SECRETKEY123");
    expect(content).not.toContain("secret-stack-frame");
    expect(content).not.toContain("tok");
  });

  it("hides malformed or message-less error JSON", async () => {
    const { h, run } = await setup([
      failedRow("not json key=SECRETKEY123", "2026-01-01 09:00:00"),
      failedRow(JSON.stringify({ message: 42, cause: "key=SECRETKEY123" }), "2026-01-01 08:00:00"),
      { ...failedRow("x", "2026-01-01 07:00:00"), error: null },
    ]);
    await using _ = h;
    const { content } = await run({});
    expect(content).not.toContain("SECRETKEY123");
    expect(content.match(/error details unavailable/g)).toHaveLength(3);
  });

  it("explains an empty result with the filter used", async () => {
    const { h, run } = await setup();
    await using _ = h;
    const { content, is_error } = await run({ job_name: "ghost", failed_only: true });
    expect(is_error).toBeUndefined();
    expect(content).toContain("No cron runs recorded");
    expect(content).toContain("ghost");
    expect(content).toContain("failed");
    expect(content).toContain("not that");
  });

  it("reports database failures", async () => {
    const { h, context, run } = await setup();
    await using _ = h;
    const broken = {
      ...context,
      cronLog: { ...context.cronLog, query: () => errAsync(appError("db", "down")) },
    };
    const out = await run({}, broken);
    expect(out).toEqual({
      content: "database error, could not read cron history",
      is_error: true,
      saved: 0,
      failed: 0,
    });
  });

  it("rejects unknown input", async () => {
    const { h, run } = await setup();
    await using _ = h;
    expect((await run({ nope: 1 })).is_error).toBe(true);
  });
});
