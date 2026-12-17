import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestHarness, type TestHarness } from "../tests/fixtures/container.ts";
import { run, type RunResult } from "./main.ts";

const toBaseUrl = (server: RunResult["public"]) => server.url.origin;

describe("Integration Test: Server Lifecycle", () => {
  let h: TestHarness;
  let servers: RunResult;
  let publicUrl: string;
  let adminUrl: string;
  const abortController = new AbortController();

  beforeAll(async () => {
    h = await createTestHarness();
    servers = await run({
      publicPort: 0,
      adminPort: 0,
      container: h.container,
      signal: abortController.signal,
      enableCrons: false,
    });

    publicUrl = toBaseUrl(servers.public);
    adminUrl = toBaseUrl(servers.admin);

    console.log(`Public server at ${publicUrl}, Admin server at ${adminUrl}`);
  });

  it("Public health check", async () => {
    const res = await fetch(`${publicUrl}/health`);
    const data = (await res.json()) as { status: string };
    expect(res.status).toBe(200);
    expect(data.status).toBe("healthy");
  });

  it("Admin health check", async () => {
    const res = await fetch(`${adminUrl}/health`);
    const data = (await res.json()) as { status: string };
    expect(res.status).toBe(200);
    expect(data.status).toBe("healthy");
  });

  it("RPC on admin", async () => {
    const { newHttpBatchRpcSession } = await import("capnweb");
    const session = (newHttpBatchRpcSession as any)(`${adminUrl}/api/rpc`);
    const n = await session.getCounter();
    expect(typeof n).toBe("number");
  });

  it("Public 404 on admin routes", async () => {
    const res = await fetch(`${publicUrl}/api/rpc`, { method: "POST" });
    expect(res.status).toBe(404);
    await res.body?.cancel();
  });

  afterAll(async () => {
    abortController.abort();
    await h.cleanup();
  });
});
