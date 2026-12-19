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

  it("keeps blank text fields", async () => {
    await using app = await startApp({
      settings: { telegram: { backstory: "A butler.", apology: "So sorry." } },
    });

    expect(await app.dashboard.save("telegram", { backstory: "", apology: "" })).toBe("saved");
    expect(await app.settings("telegram")).toMatchObject({
      backstory: "A butler.",
      apology: "So sorry.",
    });
  });

  it("saves the whole form and schedules nothing when crons are off", async () => {
    await using app = await startApp({
      settings: { telegram: { backstory: "A butler.", apology: "So sorry." } },
    });

    expect(await app.dashboard.save("telegram", { apology: "Pardon." })).toBe("saved");

    expect(await app.settings("telegram")).toMatchObject({
      backstory: "A butler.",
      apology: "Pardon.",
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
    await using app = await startApp({ claude: ["Hello.", "Again."] });
    await app.send("Hi");
    expect(app.requests[0].system).not.toContain("Speak like a pirate.");

    await app.dashboard.save("telegram", { backstory: "Speak like a pirate." });
    await app.send("Hi again");

    expect(app.requests[1].system).toContain("Speak like a pirate.");
  });
});
