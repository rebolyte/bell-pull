import { describe, expect, it } from "bun:test";
import cron from "node-cron";
import { startApp } from "../../../tests/harness/index.ts";

describe("plugin settings page", () => {
  it("keeps secrets, choices and text that were not changed, even when left blank", async () => {
    const stored = { apiKey: "secret-key", location: "Paris", units: "metric" };
    await using app = await startApp({ settings: { openweather: stored } });

    expect(await app.dashboard.save("openweather", { location: "Rome" })).toBe("saved");
    expect(await app.settings("openweather")).toMatchObject({ ...stored, location: "Rome" });

    expect(await app.dashboard.save("openweather", { apiKey: "", location: "" })).toBe("saved");
    expect(await app.settings("openweather")).toMatchObject({ ...stored, location: "Rome" });
  });

  it("keeps blank number and text fields and rejects invalid values without saving them", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryDaysBack: 3, apology: "So sorry." } },
    });

    await app.dashboard.save("telegram", { memoryDaysBack: "", apology: "" });
    expect(await app.settings("telegram")).toMatchObject({
      memoryDaysBack: 3,
      apology: "So sorry.",
    });

    expect(await app.dashboard.save("telegram", { memoryDaysBack: -1 })).toBe("error");
    expect(await app.settings("telegram")).toMatchObject({ memoryDaysBack: 3 });
  });

  it("saves the whole form and schedules nothing when crons are off", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, apology: "So sorry." } },
    });

    expect(await app.dashboard.save("telegram", { memoryDaysBack: 3 })).toBe("saved");

    expect(await app.settings("telegram")).toMatchObject({
      memoryDaysBack: 3,
      memoryInlineThreshold: 1,
      apology: "So sorry.",
      "telegram-send-daily-briefing-enabled": true,
    });
    expect([...cron.getTasks().values()].map((t) => t.name)).not.toContain(
      "telegram-send-daily-briefing",
    );
  });

  it("disables job fields while the job is off", async () => {
    await using app = await startApp();

    await app.dashboard.save("telegram", { "telegram-send-daily-briefing-enabled": false });

    await expect(app.dashboard.save("telegram", { briefingPrompt: "x" })).rejects.toThrow(
      "disabled",
    );
  });

  it("changes what the next chat turn sees", async () => {
    await using app = await startApp({
      memories: [{ text: "Lunch" }],
      claude: ["Hello.", "Again."],
    });
    await app.send("Hi");
    expect(app.requests[0].system).toContain("Lunch");

    await app.dashboard.save("telegram", { memoryInlineThreshold: 0, memoryRecentUndated: 0 });
    await app.send("Hi again");

    expect(app.requests[1].system).not.toContain("Lunch");
    expect(app.requests[1].system).toContain("Stored but not listed here: 1");
  });

  it("links to OAuth whether or not the plugin is connected", async () => {
    const client = { clientId: "id", clientSecret: "secret" };
    await using app = await startApp({
      settings: { "google-calendar": { ...client, accessToken: "token" }, ticktick: client },
    });

    const connected = await app.dashboard.view("plugins/google-calendar");
    expect(connected).toContain('href="/oauth/google-calendar/authorize"');
    expect(connected).toContain("Reconnect");

    const disconnected = await app.dashboard.view("plugins/ticktick");
    expect(disconnected).toContain('href="/oauth/ticktick/authorize"');
    expect(disconnected).not.toContain("Reconnect");
  });
});
