import { describe, expect, test } from "bun:test";
import { adminUrl, parseEnv, parsePorts, run } from "./check.ts";
import type { FetchFn } from "./set-webhook.ts";

const TOKEN = "1234:abcTOKEN";
const SECRET = "s3cret_-value";
const NOW = 1_700_000_000_000;
const env = {
  PUBLIC_URL: "https://example.com/",
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_WEBHOOK_SECRET: SECRET,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const status = (code: number) => new Response("", { status: code });

const goodInfo = {
  url: "https://example.com/webhook/telegram",
  pending_update_count: 0,
};

type Routes = Partial<Record<string, () => Response | Promise<Response>>>;

const router =
  (overrides: Routes = {}): FetchFn =>
  async (url, init) => {
    const key = `${init.method ?? "GET"} ${url}`;
    const defaults: Routes = {
      "GET https://example.com/health": () => json({ status: "healthy" }),
      [`GET https://api.telegram.org/bot${TOKEN}/getWebhookInfo`]: () =>
        json({ ok: true, result: goodInfo }),
      "POST https://example.com/webhook/telegram": () => status(401),
      "POST https://example.com/api/plugins/apple-health/ingest": () => status(401),
      "GET https://example.com/dashboard": () => status(404),
      "GET http://example.com:8001/dashboard": () => {
        throw new Error("ECONNREFUSED");
      },
      "GET http://example.com:8084/dashboard": () => {
        throw new Error("ECONNREFUSED");
      },
    };
    const handler = { ...defaults, ...overrides }[key];
    if (!handler) throw new Error(`unrouted ${key}`);
    return handler();
  };

const exec = (overrides: Routes = {}, e: Record<string, string | undefined> = env) =>
  run(e, [], router(overrides), NOW);

const infoRoute = (result: unknown): Routes => ({
  [`GET https://api.telegram.org/bot${TOKEN}/getWebhookInfo`]: () => json({ ok: true, result }),
});

describe("parseEnv", () => {
  test("defaults ports, secret optional", () => {
    const r = parseEnv({ PUBLIC_URL: env.PUBLIC_URL, TELEGRAM_BOT_TOKEN: TOKEN })._unsafeUnwrap();
    expect(r.adminPorts).toEqual(["8001", "8084"]);
    expect(r.secret).toBeUndefined();
    expect(r.publicUrl).toBe("https://example.com");
  });

  test("reports missing required", () => {
    const msg = parseEnv({})._unsafeUnwrapErr();
    expect(msg).toContain("PUBLIC_URL");
    expect(msg).toContain("TELEGRAM_BOT_TOKEN");
  });

  test("parsePorts trims and drops junk", () => {
    expect(parsePorts(" 1, 2,x,,3 ")).toEqual(["1", "2", "3"]);
  });

  test("adminUrl uses http and hostname", () => {
    expect(adminUrl("https://example.com:8443", "8001")).toBe("http://example.com:8001/dashboard");
  });
});

describe("run", () => {
  test("all pass", async () => {
    const out = await exec();
    expect(out.code).toBe(0);
    expect(out.lines).toContain("PASS health");
    expect(out.lines.at(-1)).toBe("7 passed, 0 failed");
  });

  test("invalid env exits 1 without fetching", async () => {
    let called = false;
    const out = await run({}, [], async () => {
      called = true;
      return status(200);
    });
    expect(out.code).toBe(1);
    expect(called).toBe(false);
  });

  test("health non-200", async () => {
    const out = await exec({ "GET https://example.com/health": () => status(503) });
    expect(out.code).toBe(1);
    expect(out.lines).toContain("FAIL health: status 503");
  });

  test("health unhealthy body", async () => {
    const out = await exec({ "GET https://example.com/health": () => json({ status: "sick" }) });
    expect(out.lines.join("\n")).toContain("FAIL health");
  });

  test("health unreachable runs remaining checks", async () => {
    const out = await exec({
      "GET https://example.com/health": () => {
        throw new Error("boom");
      },
    });
    expect(out.code).toBe(1);
    expect(out.lines).toContain("FAIL health: boom");
    expect(out.lines.at(-1)).toBe("6 passed, 1 failed");
  });

  test("webhook url mismatch", async () => {
    const out = await exec(infoRoute({ ...goodInfo, url: "https://other.com/x" }));
    expect(out.lines.join("\n")).toContain("FAIL telegram-webhook: url is");
  });

  test("recent telegram error fails with message", async () => {
    const out = await exec(
      infoRoute({ ...goodInfo, last_error_date: NOW / 1000 - 60, last_error_message: "timeout" }),
    );
    expect(out.lines.join("\n")).toContain("recent error: timeout");
    expect(out.code).toBe(1);
  });

  test("old telegram error ignored", async () => {
    const out = await exec(
      infoRoute({ ...goodInfo, last_error_date: NOW / 1000 - 7200, last_error_message: "old" }),
    );
    expect(out.code).toBe(0);
  });

  test("pending over threshold fails", async () => {
    const out = await exec(infoRoute({ ...goodInfo, pending_update_count: 11 }));
    expect(out.lines.join("\n")).toContain("pending_update_count 11 > 10");
    expect(out.code).toBe(1);
  });

  test("telegram api not ok", async () => {
    const out = await exec({
      [`GET https://api.telegram.org/bot${TOKEN}/getWebhookInfo`]: () =>
        json({ ok: false, description: "Unauthorized" }),
    });
    expect(out.lines).toContain("FAIL telegram-webhook: Unauthorized");
  });

  test("webhook accepts unauthenticated", async () => {
    const out = await exec({ "POST https://example.com/webhook/telegram": () => status(200) });
    expect(out.lines).toContain("FAIL webhook-auth: webhook accepts unauthenticated requests");
  });

  test("webhook non-401 non-2xx fails", async () => {
    const out = await exec({ "POST https://example.com/webhook/telegram": () => status(500) });
    expect(out.lines).toContain("FAIL webhook-auth: expected 401, got 500");
  });

  test("plugin 404 passes with note", async () => {
    const out = await exec({
      "POST https://example.com/api/plugins/apple-health/ingest": () => status(404),
    });
    expect(out.lines).toContain("PASS plugin-auth: plugin route missing");
    expect(out.code).toBe(0);
  });

  test("plugin 2xx fails", async () => {
    const out = await exec({
      "POST https://example.com/api/plugins/apple-health/ingest": () => status(202),
    });
    expect(out.lines.join("\n")).toContain("FAIL plugin-auth");
  });

  test("public dashboard 200 fails", async () => {
    const out = await exec({ "GET https://example.com/dashboard": () => status(200) });
    expect(out.lines).toContain("FAIL dashboard-public: dashboard served publicly");
  });

  test("admin port reachable fails", async () => {
    const out = await exec({ "GET http://example.com:8001/dashboard": () => status(200) });
    expect(out.lines).toContain("FAIL admin-port-8001: admin reachable publicly on :8001");
    expect(out.code).toBe(1);
  });

  test("admin port connect error passes", async () => {
    const out = await exec();
    expect(out.lines).toContain("PASS admin-port-8001: unreachable");
  });

  test("admin port non-2xx passes", async () => {
    const out = await exec({ "GET http://example.com:8084/dashboard": () => status(403) });
    expect(out.lines).toContain("PASS admin-port-8084");
  });

  test("custom ports", async () => {
    const out = await exec(
      { "GET http://example.com:9000/dashboard": () => status(403) },
      { ...env, CHECK_ADMIN_PORTS: "9000" },
    );
    expect(out.lines.filter((l) => l.includes("admin-port"))).toEqual(["PASS admin-port-9000"]);
  });

  test("timeout signal passed and timeout treated as error", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      signals.push(init.signal);
      const e = new Error(`timed out ${url}`);
      e.name = "TimeoutError";
      throw e;
    };
    const out = await run(env, [], fetchFn, NOW);
    expect(signals.length).toBe(7);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(out.lines).toContain("PASS admin-port-8001: unreachable");
    expect(out.lines.join("\n")).toContain("FAIL health: timed out");
    expect(out.code).toBe(1);
  });

  test("no token or secret in output", async () => {
    const fetchFn: FetchFn = async (url, init) => {
      throw new Error(`failed ${url} body=${String(init.body)} secret=${SECRET} token=${TOKEN}`);
    };
    const text = (await run(env, [], fetchFn, NOW)).lines.join("\n");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("***");
  });
});
