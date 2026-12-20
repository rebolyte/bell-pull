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
