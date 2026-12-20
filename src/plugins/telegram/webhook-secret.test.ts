import { describe, expect, it } from "bun:test";
import { startApp } from "../../../tests/harness/index.ts";
import { testConfig } from "../../../tests/fixtures/config.ts";

const header = "x-telegram-bot-api-secret-token";

describe("telegram webhook secret", () => {
  it("rejects missing secret header without handling the update", async () => {
    await using app = await startApp();
    const res = await app.webhook("hi");
    expect(res.status).toBe(401);
    expect(await app.chat()).toEqual([]);
  });

  it("rejects wrong secret header without handling the update", async () => {
    await using app = await startApp();
    const res = await app.webhook("hi", { [header]: "wrong" });
    expect(res.status).toBe(401);
    expect(await app.chat()).toEqual([]);
  });

  it("accepts matching secret header", async () => {
    await using app = await startApp({ claude: ["ok"] });
    const res = await app.webhook("hi", { [header]: testConfig.TELEGRAM_WEBHOOK_SECRET });
    expect(res.status).toBe(200);
  });
});
