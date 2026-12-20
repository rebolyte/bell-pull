import { describe, expect, it } from "bun:test";
import * as R from "remeda";
import { startApp } from "../../../tests/harness/index.ts";
import { CronLogState } from "../../domains/cron-log/schema.ts";
import { appError } from "../../errors.ts";

type App = Awaited<ReturnType<typeof startApp>>;

const items = R.range(1, 52).map((n) => `item-${String(n).padStart(2, "0")}`);

const itemsIn = (html: string) => [...html.matchAll(/item-\d\d/g)].map(([item]) => item);

const seeds: Record<string, (app: App) => Promise<unknown>> = {
  memories: ({ db }) =>
    db
      .insertInto("memories")
      .values(items.map((text) => ({ text })))
      .execute(),
  messages: ({ db, container }) =>
    db
      .insertInto("messages")
      .values(
        items.map((message) => ({
          chatId: container.config.TELEGRAM_CHAT_ID,
          senderId: "456",
          senderName: "TestUser",
          isBot: 0,
          message,
        })),
      )
      .execute(),
  "cron-logs": ({ db }) =>
    db
      .insertInto("cronLog")
      .values(items.map((jobName) => ({ jobName, state: CronLogState.OK, durationMs: 5 })))
      .execute(),
};

describe("dashboard lists", () => {
  it.each(Object.keys(seeds))("pages through %s, newest first", async (name) => {
    await using app = await startApp();
    await seeds[name](app);

    const first = await app.dashboard.view(name);
    const second = await app.dashboard.view(`${name}?page=2`);

    expect(itemsIn(first)).toEqual(items.slice(1).toReversed());
    expect(first).toContain('href="?page=2"');
    expect(itemsIn(second)).toEqual(["item-01"]);
    expect(second).toContain('href="?page=1"');
    expect(second).not.toContain('href="?page=3"');
  });

  it("deletes a memory, and offers no delete for synced ones", async () => {
    await using app = await startApp({
      memories: [
        { id: 1, text: "Likes oat milk", source: "telegram" },
        { id: 2, text: "Standup", source: "google-calendar", externalId: "gcal-1" },
      ],
    });

    expect(await app.dashboard.deletableMemories()).toEqual(["/dashboard/memories/1"]);
    await app.dashboard.deleteMemory(1);

    expect((await app.memories()).map((m) => m.text)).toEqual(["Standup"]);
  });

  it("shows why a cron run failed without exposing the cause, in local time", async () => {
    await using app = await startApp();
    await app.db
      .insertInto("cronLog")
      .values({
        jobName: "openweather-sync",
        state: CronLogState.ERROR,
        error: JSON.stringify(appError("plugin", "Weather fetch failed", new Error("appid=LEAK"))),
        durationMs: 5,
        createdAt: "2026-01-01 06:00:00",
      })
      .execute();

    const html = await app.dashboard.view("cron-logs");

    expect(html).toContain("2025-12-31 22:00");
    expect(html).toContain("Weather fetch failed");
    expect(html).not.toContain("LEAK");
  });
});
