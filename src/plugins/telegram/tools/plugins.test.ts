import { describe, expect, it } from "bun:test";
import { startApp } from "../../../../tests/harness/index.ts";
import { pluginTools } from "./plugins.ts";

type App = Awaited<ReturnType<typeof startApp>>;

const listPlugins = async ({ container }: App, input = {}) =>
  (await pluginTools[0].run(input, { ...container, today: "2026-01-01", timezone: "UTC" })).content;

describe("list_plugins", () => {
  it("never shows the credentials of any installed plugin", async () => {
    const oauthCredentials = {
      clientId: "client",
      clientSecret: "LEAK-client-secret",
      accessToken: "LEAK-access",
      refreshToken: "LEAK-refresh",
    };
    await using app = await startApp({
      settings: {
        "google-calendar": oauthCredentials,
        ticktick: oauthCredentials,
        openweather: { apiKey: "LEAK-openweather" },
        "apple-health": { apiKey: "LEAK-apple-health" },
      },
    });

    const content = await listPlugins(app);

    expect(content).not.toContain("LEAK");
    expect(content.match(/oauth connected: yes/g)).toHaveLength(2);
    expect(content.match(/setting (clientSecret|apiKey): set$/gm)).toHaveLength(4);
  });

  it("reports cron changes made in the dashboard", async () => {
    await using app = await startApp();
    await app.dashboard.save("letterboxd", {
      username: "jim",
      "letterboxd-sync-schedule": "30 6 * * *",
    });
    await app.dashboard.save("telegram", { "telegram-send-daily-briefing-enabled": false });

    const content = await listPlugins(app);

    expect(content).toContain('cron job letterboxd-sync: schedule "30 6 * * *", job enabled: yes');
    expect(content).toMatch(/cron job telegram-send-daily-briefing: .*, job enabled: no/);
  });

  it("calls a prompt customized only if it was edited, not because the form was saved", async () => {
    await using app = await startApp();
    await app.dashboard.save("telegram", { apology: "Beg pardon." });
    const saved = (await app.settings("telegram"))!;
    const browserLineEndings = String(saved.systemPrompt).replaceAll("\n", "\r\n");
    (
      await app.container.plugins.setConfig("telegram", {
        ...saved,
        systemPrompt: browserLineEndings,
      })
    )._unsafeUnwrap();

    const content = await listPlugins(app, { name: "telegram" });

    expect(content).toContain("setting backstory: default,");
    expect(content).toContain("setting systemPrompt: default,");
    expect(content).toContain('setting apology: customized, 11 chars: "Beg pardon."');
  });
});
