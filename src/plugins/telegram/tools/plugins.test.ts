import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import * as z from "zod";
import { createTestHarness } from "../../../../tests/fixtures/container.ts";
import { appError } from "../../../errors.ts";
import { hidden, managed, secret, textarea, cron } from "../../../services/config-schema.ts";
import type { PluginCatalog } from "../../../types/index.ts";
import { createTestDb } from "../../../utils/harness.ts";
import type { ToolContext } from "./define.ts";
import { pluginTools } from "./plugins.ts";

const job = (name: string, schedule: string) => ({
  name,
  schedule,
  run: () => okAsync(null),
});

const catalog: PluginCatalog = [
  {
    name: "gmail",
    displayName: "Gmail",
    oauth: { createClient: () => ({}) as never, scopes: [] },
    configSchema: z.object({
      clientId: z.string().default("client-default"),
      clientSecret: secret(z.string()),
      accessToken: managed(z.string().optional()),
      refreshToken: hidden(z.string().optional()),
      "sync-schedule": cron(z.string().default("0 * * * *")),
      limit: z.number().default(10),
      prompt: textarea(z.string().default("DEFAULT PROMPT TEXT")),
      mode: z.enum(["a", "b"]).default("a"),
      notes: z.string().optional(),
    }),
    cronJobs: (config: Record<string, unknown>) => [
      job("sync", (config["sync-schedule"] as string) ?? "0 * * * *"),
      job("digest", "0 8 * * *"),
    ],
  },
  { name: "weather", cronJobs: [job("fetch", "5 5 * * *")] },
  { name: "plain" },
];

const makeContext = async (overrides: Partial<ToolContext> = {}) => {
  const db = await createTestDb();
  const { container } = await createTestHarness({ db });
  const context: ToolContext = {
    ...container,
    catalog,
    today: "2026-01-01",
    timezone: "UTC",
    ...overrides,
  };
  return { context, container, db };
};

const run = (context: ToolContext, args: unknown = {}) => pluginTools[0].run(args, context);

describe("list_plugins", () => {
  it("is read-only and lists unconfigured plugins with defaults", async () => {
    const { context, db } = await makeContext();
    const out = await run(context);
    expect(out).toMatchObject({ saved: 0, failed: 0 });
    expect(out.is_error).toBeUndefined();
    expect(out.content).toContain("gmail (Gmail): not configured");
    expect(out.content).toContain("oauth connected: no");
    expect(out.content).toContain("weather: not configured");
    expect(out.content).toContain("plain: not configured");
    expect(out.content).toContain("setting limit: 10 (default)");
    await db.destroy();
  });

  it("redacts secrets and managed tokens, reports oauth and flags", async () => {
    const { context, container, db } = await makeContext();
    (
      await container.plugins.setConfig(
        "gmail",
        {
          clientSecret: "SUPERSECRET",
          accessToken: "TOKEN-ABC",
          refreshToken: "REFRESH-XYZ",
          undeclared: "LEAKME",
          limit: 25,
          "sync-schedule": "*/5 * * * *",
          "digest-enabled": false,
          prompt: "custom prompt body",
        },
        false,
      )
    )._unsafeUnwrap();
    const { content } = await run(context);
    for (const leak of ["SUPERSECRET", "TOKEN-ABC", "REFRESH-XYZ", "LEAKME", "custom prompt body"])
      expect(content).not.toContain(leak);
    expect(content).toContain("gmail (Gmail): configured, plugin enabled flag: no");
    expect(content).toContain("oauth connected: yes");
    expect(content).toContain("setting clientSecret: set");
    expect(content).toContain("setting limit: 25");
    expect(content).toContain('cron job sync: schedule "*/5 * * * *", job enabled: yes');
    expect(content).toContain('cron job digest: schedule "0 8 * * *", job enabled: no');
    expect(content).not.toContain("setting sync-schedule");
    expect(content).not.toContain("accessToken");
    expect(content).not.toContain("refreshToken");
    expect(content).toContain("setting prompt: customized, 18 chars");
    expect(content).toContain("setting notes: not set");
    await db.destroy();
  });

  it("shows secret as not set and oauth disconnected without a token", async () => {
    const { context, container, db } = await makeContext();
    (await container.plugins.setConfig("gmail", { accessToken: "" }))._unsafeUnwrap();
    const { content } = await run(context);
    expect(content).toContain("setting clientSecret: not set");
    expect(content).toContain("oauth connected: no");
    await db.destroy();
  });

  it("narrows to one plugin and shows truncated textarea", async () => {
    const { context, container, db } = await makeContext();
    (await container.plugins.setConfig("gmail", { prompt: "x".repeat(900) }))._unsafeUnwrap();
    const detail = await run(context, { name: "gmail" });
    expect(detail.content).not.toContain("weather");
    expect(detail.content).toContain("customized, 900 chars");
    expect(detail.content).toContain("x".repeat(500));
    expect(detail.content).not.toContain("x".repeat(501));
    expect(detail.content).toContain("(truncated)");

    const defaults = await run(context, { name: "weather" });
    expect(defaults.content).toContain('cron job fetch: schedule "5 5 * * *", job enabled: yes');

    (await container.plugins.setConfig("gmail", {}))._unsafeUnwrap();
    const dflt = await run(context, { name: "gmail" });
    expect(dflt.content).toContain("default, 19 chars");
    expect(dflt.content).toContain("DEFAULT PROMPT TEXT");
    const summary = await run(context);
    expect(summary.content).toContain("setting prompt: default, 19 chars");
    expect(summary.content).not.toContain("DEFAULT PROMPT TEXT");
    await db.destroy();
  });

  it("fails on unknown plugin, listing installed names", async () => {
    const { context, db } = await makeContext();
    const out = await run(context, { name: "nope" });
    expect(out.is_error).toBe(true);
    expect(out.content).toContain("gmail, weather, plain");
    await db.destroy();
  });

  it("rejects unknown input keys", async () => {
    const { context, db } = await makeContext();
    expect((await run(context, { other: 1 })).is_error).toBe(true);
    await db.destroy();
  });

  it("reports malformed config as unreadable without echoing it", async () => {
    const { context, db } = await makeContext();
    await db
      .insertInto("pluginConfigs")
      .values({ pluginName: "gmail", config: JSON.stringify(["SECRETBLOB"]), enabled: 1 })
      .execute();
    const { content } = await run(context);
    expect(content).toContain("gmail (Gmail): configured, plugin enabled flag: yes");
    expect(content).toContain("settings: unreadable");
    expect(content).not.toContain("SECRETBLOB");
    expect(content).toContain("weather: not configured");
    await db.destroy();
  });

  it("returns a database failure", async () => {
    const { context, container, db } = await makeContext();
    const broken = {
      ...container.plugins,
      listConfigs: () => errAsync(appError("db", "boom")),
    };
    const out = await run({ ...context, plugins: broken });
    expect(out).toMatchObject({ is_error: true, saved: 0, failed: 0 });
    expect(out.content).toBe("database error, could not list plugins");
    await db.destroy();
  });
});
