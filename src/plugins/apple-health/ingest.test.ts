import { describe, expect, it } from "bun:test";
import { startApp } from "../../../tests/harness/index.ts";

const KEY = "health-key";
const sleepLine = (stage: string, duration: number) =>
  JSON.stringify({ duration, stage, start: "a", end: "b" });

const setup = () => startApp({ settings: { "apple-health": { apiKey: KEY } } });

const ingest = (
  app: Awaited<ReturnType<typeof setup>>,
  body: string,
  headers: Record<string, string> = { "x-api-key": KEY },
) =>
  app.public.request("/api/plugins/apple-health/ingest", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });

describe("apple-health ingest", () => {
  it("stores memory and metrics for a valid payload", async () => {
    await using app = await setup();
    const sleep = [sleepLine("Core", 300), sleepLine("Deep", 60)].join("\n");
    const res = await ingest(
      app,
      JSON.stringify({ date: "2024-01-15", data: { steps: 100, sleep } }),
    );
    expect(res.status).toBe(200);
    expect((await app.memories()).map((m) => m.text)).toEqual([
      expect.stringContaining("100 steps"),
    ]);
    expect((await app.metrics()).length).toBeGreaterThan(0);
  });

  it("rejects missing and wrong keys with 401", async () => {
    await using app = await setup();
    const body = JSON.stringify({ date: "2024-01-15", data: { steps: 1 } });
    expect((await ingest(app, body, {})).status).toBe(401);
    expect((await ingest(app, body, { "x-api-key": "wrong" })).status).toBe(401);
    expect((await ingest(app, body, { "x-api-key": `${KEY}x` })).status).toBe(401);
    expect(await app.memories()).toEqual([]);
  });

  it("rejects invalid json with 400", async () => {
    await using app = await setup();
    expect((await ingest(app, "{nope")).status).toBe(400);
  });

  it("rejects invalid payload with 400", async () => {
    await using app = await setup();
    expect((await ingest(app, JSON.stringify({ date: 1 }))).status).toBe(400);
  });

  it("rejects malformed sleep lines with 400", async () => {
    await using app = await setup();
    const res = await ingest(
      app,
      JSON.stringify({ date: "2024-01-15", data: { sleep: `${sleepLine("Core", 1)}\nnot json` } }),
    );
    expect(res.status).toBe(400);
    expect(await app.memories()).toEqual([]);
  });
});
