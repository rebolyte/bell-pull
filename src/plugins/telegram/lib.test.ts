import { describe, expect, it } from "bun:test";
import type { Api } from "grammy";
import { createTestHarness } from "../../../tests/fixtures/container.ts";
import { sendAndStoreMessage } from "./lib.ts";

describe("sendAndStoreMessage footer", () => {
  const send = async (content: string, footer?: string) => {
    const h = await createTestHarness();
    try {
      const chunks = (
        await sendAndStoreMessage({
          msgCtx: { api: h.mockApi as unknown as Api, chatId: "123" },
          content,
          footer,
          messagesDomain: h.container.messages,
          config: { ...h.container.config, RATE_LIMIT_DELAY_MS: 0 },
        })
      )._unsafeUnwrap();
      const stored = (await h.container.messages.getChatHistory({ chatId: "123" }))._unsafeUnwrap();
      return {
        chunks,
        sent: h.mockApi.sent.map((m) => m.text),
        stored: stored.map((m) => m.message),
      };
    } finally {
      await h.cleanup();
    }
  };

  it("sends italic footer after a blank line but does not store it", async () => {
    const { chunks, sent, stored } = await send("Done.", "1 change saved");
    expect(sent).toEqual(["Done.\n\n_1 change saved_"]);
    expect(stored).toEqual(["Done."]);
    expect(chunks).toEqual(["Done."]);
  });

  it("appends the footer to the last chunk only", async () => {
    const content = Array.from({ length: 100 }, (_, i) => `Line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    const { sent, stored } = await send(content, "2 failed");
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.slice(0, -1).some((t) => t.includes("2 failed"))).toBe(false);
    expect(sent.at(-1)!.endsWith("\n\n_2 failed_")).toBe(true);
    expect(stored.some((t) => t.includes("2 failed"))).toBe(false);
  });

  it("sends plain content without footer", async () => {
    expect((await send("Hi")).sent).toEqual(["Hi"]);
  });
});
