import { describe, expect, test } from "bun:test";
import {
  buildSetWebhookRequest,
  buildWebhookUrl,
  formatDryRun,
  parseEnv,
  run,
  type FetchFn,
} from "./set-webhook.ts";

const TOKEN = "1234:abcTOKEN";
const SECRET = "s3cret_-value";
const env = {
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_WEBHOOK_SECRET: SECRET,
  PUBLIC_URL: "https://example.com/",
};

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body));

describe("parseEnv", () => {
  test("accepts valid env", () => {
    expect(parseEnv(env).isOk()).toBe(true);
  });

  test("reports missing values", () => {
    const r = parseEnv({});
    expect(r.isErr()).toBe(true);
    const msg = r._unsafeUnwrapErr();
    expect(msg).toContain("TELEGRAM_BOT_TOKEN");
    expect(msg).toContain("TELEGRAM_WEBHOOK_SECRET");
    expect(msg).toContain("PUBLIC_URL");
  });

  test("rejects bad secret charset", () => {
    const r = parseEnv({ ...env, TELEGRAM_WEBHOOK_SECRET: "bad secret!" });
    expect(r._unsafeUnwrapErr()).toContain("TELEGRAM_WEBHOOK_SECRET");
  });

  test("rejects invalid PUBLIC_URL", () => {
    expect(parseEnv({ ...env, PUBLIC_URL: "nope" }).isErr()).toBe(true);
  });
});

describe("buildWebhookUrl", () => {
  test("strips trailing slashes", () => {
    expect(buildWebhookUrl("https://a.com/")).toBe("https://a.com/webhook/telegram");
    expect(buildWebhookUrl("https://a.com")).toBe("https://a.com/webhook/telegram");
  });
});

describe("buildSetWebhookRequest", () => {
  test("posts json body", () => {
    const req = buildSetWebhookRequest(parseEnv(env)._unsafeUnwrap());
    expect(req.url).toBe(`https://api.telegram.org/bot${TOKEN}/setWebhook`);
    expect(req.init.method).toBe("POST");
    expect(JSON.parse(req.init.body as string)).toEqual({
      url: "https://example.com/webhook/telegram",
      secret_token: SECRET,
    });
  });
});

describe("dry run", () => {
  test("output has no secrets and no network", async () => {
    const calls: string[] = [];
    const fetchFn: FetchFn = async (url) => {
      calls.push(url);
      return jsonResponse({ ok: true });
    };
    const out = await run(env, ["--dry-run"], fetchFn);
    const text = out.lines.join("\n");
    expect(out.code).toBe(0);
    expect(text).toContain("https://example.com/webhook/telegram");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
    expect(formatDryRun(parseEnv(env)._unsafeUnwrap()).join("\n")).toContain("set");
  });
});

describe("run", () => {
  test("success prints webhook info", async () => {
    const fetchFn: FetchFn = async (url) =>
      url.endsWith("/setWebhook")
        ? jsonResponse({ ok: true, result: true })
        : jsonResponse({
            ok: true,
            result: {
              url: "https://example.com/webhook/telegram",
              pending_update_count: 3,
              last_error_message: "boom",
              last_error_date: 1700000000,
            },
          });
    const out = await run(env, [], fetchFn);
    const text = out.lines.join("\n");
    expect(out.code).toBe(0);
    expect(text).toContain("pending_update_count: 3");
    expect(text).toContain("last_error_message: boom");
    expect(text).toContain("last_error_date: 2023-11-14");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET);
  });

  test("telegram failure exits 1", async () => {
    const fetchFn: FetchFn = async () => jsonResponse({ ok: false, description: "Unauthorized" });
    const out = await run(env, [], fetchFn);
    expect(out.code).toBe(1);
    expect(out.lines.join("\n")).toContain("Unauthorized");
  });

  test("invalid env exits 1 without fetching", async () => {
    let called = false;
    const fetchFn: FetchFn = async () => {
      called = true;
      return jsonResponse({ ok: true });
    };
    const out = await run({}, [], fetchFn);
    expect(out.code).toBe(1);
    expect(called).toBe(false);
  });

  test("fetch error never leaks token or secret", async () => {
    const fetchFn: FetchFn = async (url, init) => {
      throw new Error(`request to ${url} failed body=${String(init.body)}`);
    };
    const out = await run(env, [], fetchFn);
    const text = out.lines.join("\n");
    expect(out.code).toBe(1);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET);
  });
});
