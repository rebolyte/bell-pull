import { describe, expect, test } from "bun:test";
import { httpChecks, webhookIssues } from "./check.ts";
import { redact, webhookUrl } from "./set-webhook.ts";

const passes = (name: string, s: number | null) =>
  httpChecks("https://bp.example.com", ["8001"])
    .find((c) => c.name === name)!
    .pass(s);

describe("set-webhook", () => {
  test("webhookUrl strips trailing slash", () => {
    expect(webhookUrl("https://bp.example.com/")).toBe("https://bp.example.com/webhook/telegram");
  });

  test("redact hides secrets", () => {
    expect(redact("bot123:abc failed s3cret", ["123:abc", "s3cret"])).toBe("bot*** failed ***");
  });
});

describe("check", () => {
  test("auth endpoints must reject", () => {
    expect(passes("webhook-auth", 401)).toBe(true);
    expect(passes("webhook-auth", 200)).toBe(false);
    expect(passes("ingest-auth", 404)).toBe(true);
  });

  test("admin port must be closed", () => {
    expect(passes("admin-port-8001-closed", null)).toBe(true);
    expect(passes("admin-port-8001-closed", 200)).toBe(false);
  });

  test("webhookIssues", () => {
    const url = "https://bp.example.com/webhook/telegram";
    const now = 1_000_000;
    expect(webhookIssues({ url, pending_update_count: 0 }, url, now)).toEqual([]);
    expect(
      webhookIssues(
        {
          url: "",
          pending_update_count: 11,
          last_error_date: now - 60,
          last_error_message: "boom",
        },
        url,
        now,
      ),
    ).toEqual(['url is ""', "recent error: boom", "11 pending updates"]);
  });
});
