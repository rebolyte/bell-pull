import { describe, expect, it } from "bun:test";
import { startApp } from "../tests/harness/index.ts";

const basic = (creds: string) => ({ authorization: `Basic ${btoa(creds)}` });

describe("admin app", () => {
  it("rejects cross-origin form posts", async () => {
    await using app = await startApp();
    const res = await app.admin.request("/dashboard/general", {
      method: "POST",
      headers: {
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "a=b",
    });
    expect(res.status).toBe(403);
  });

  it("sends no CORS headers on admin, sends them on public", async () => {
    await using app = await startApp();
    const headers = { origin: "http://evil.example" };
    const admin = await app.admin.request("/health", { headers });
    const pub = await app.public.request("/health", { headers });
    expect(admin.headers.get("access-control-allow-origin")).toBeNull();
    expect(pub.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("requires basic auth when configured, except /health", async () => {
    await using app = await startApp({ config: { ADMIN_BASIC_AUTH: "me:s3cret" } });
    const status = async (path: string, creds?: string) =>
      (await app.admin.request(path, { headers: creds ? basic(creds) : {} })).status;
    expect(await status("/health")).toBe(200);
    expect(await status("/dashboard")).toBe(401);
    expect(await status("/dashboard", "me:wrong")).toBe(401);
    expect(await status("/dashboard", "me:s3cret")).toBe(302);
  });
});

describe("error responses", () => {
  const boom = async (which: "admin" | "public") => {
    await using app = await startApp();
    app[which].get("/boom", () => {
      throw new Error("db password leaked");
    });
    const res = await app[which].request("/boom");
    return { status: res.status, body: await res.json() };
  };

  it("public hides error details", async () => {
    expect(await boom("public")).toEqual({ status: 500, body: { error: "internal error" } });
  });

  it("admin keeps error message", async () => {
    expect(await boom("admin")).toEqual({
      status: 500,
      body: { error: "db password leaked" },
    });
  });
});

describe("public body limit", () => {
  it("rejects bodies over 1MB", async () => {
    await using app = await startApp();
    const res = await app.public.request("/api/plugins/apple-health/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    expect(res.status).toBe(413);
  });
});
