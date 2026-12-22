import { describe, expect, it } from "bun:test";
import { startApp } from "../tests/harness/index.ts";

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
