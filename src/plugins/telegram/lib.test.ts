import { describe, expect, it } from "bun:test";
import type { Api } from "grammy";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import { sendAndStoreMessage } from "./lib.ts";

describe("sendAndStoreMessage footer", () => {
  const send = async (content: string, footer: string) => {
    await using h = await createTestHarness();
    await sendAndStoreMessage({
      msgCtx: { api: h.mockApi as unknown as Api, chatId: "123" },
      content,
      footer,
      messagesDomain: h.container.messages,
      config: { ...h.container.config, RATE_LIMIT_DELAY_MS: 0 },
    });
    const stored = (await h.container.messages.getChatHistory({ chatId: "123" }))._unsafeUnwrap();
    return { sent: h.mockApi.sent.map((m) => m.text), stored: stored.map((m) => m.message) };
  };

  it("sends an italic footer on the last chunk only and never stores it", async () => {
    const content = Array.from({ length: 100 }, (_, i) => `Line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    const { sent, stored } = await send(content, "2 failed");
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.slice(0, -1).some((t) => t.includes("2 failed"))).toBe(false);
    expect(sent.at(-1)!.endsWith("\n\n_2 failed_")).toBe(true);
    expect(stored.some((t) => t.includes("2 failed"))).toBe(false);
  });
});
