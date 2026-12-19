import { describe, expect, it } from "bun:test";
import { says, startApp, user } from "../../../tests/harness/index.ts";

describe("plugin settings page", () => {
  it("keeps secrets, choices and text that were not changed, even when left blank", async () => {
    const stored = { apiKey: "secret-key", location: "Paris", units: "metric" };
    await using app = await startApp({ settings: { openweather: stored } });

    await app.dashboard.save("openweather", { location: "Rome" });
    expect(await app.dashboard.settings("openweather")).toMatchObject({
      ...stored,
      location: "Rome",
    });

    await app.dashboard.save("openweather", { apiKey: "", location: "" });
    expect(await app.dashboard.settings("openweather")).toMatchObject({
      ...stored,
      location: "Rome",
    });
  });

  it("keeps blank number and text fields and rejects invalid values without saving them", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryDaysBack: 3, apology: "So sorry." } },
    });

    await app.dashboard.save("telegram", { memoryDaysBack: "", apology: "" });
    expect(await app.dashboard.settings("telegram")).toMatchObject({
      memoryDaysBack: 3,
      apology: "So sorry.",
    });

    await expect(app.dashboard.save("telegram", { memoryDaysBack: -1 })).rejects.toThrow(
      "Saving telegram settings failed",
    );
    expect(await app.dashboard.settings("telegram")).toMatchObject({ memoryDaysBack: 3 });
  });

  it("changes what the next chat turn sees", async () => {
    await using app = await startApp({ memories: [{ text: "Lunch" }] });
    await app.telegram.conversation(user("Hi"), says("Hello."));
    expect(app.claude.saw.memories).toEqual(["Lunch"]);

    await app.dashboard.save("telegram", { memoryInlineThreshold: 0, memoryRecentUndated: 0 });
    await app.telegram.conversation(user("Hi again"), says("Hello again."));

    expect(app.claude.saw.memories).toEqual([]);
    expect(app.claude.saw.omitted).toBe(1);
  });
});
