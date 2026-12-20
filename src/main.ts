import { makeServers, ServerOptions } from "./server.ts";
import { makeContainer } from "./container.ts";
import { Container } from "./types/index.ts";

export interface RunOptions extends ServerOptions {
  publicPort?: number;
  adminPort?: number;
  container?: Container;
  signal?: AbortSignal;
}

type BunServer = ReturnType<typeof Bun.serve>;

export type RunResult = {
  public: BunServer;
  admin: BunServer;
};

export const run = async (opts: RunOptions = {}): Promise<RunResult> => {
  const container = opts.container ?? (await makeContainer());
  const apps = await makeServers(container, opts);

  const { log, config } = container;

  const publicServer = Bun.serve({
    hostname: config.HOST,
    port: opts.publicPort ?? config.PUBLIC_PORT,
    fetch: apps.public.fetch,
  });
  log.info(`public server listening on ${publicServer.url}`);

  const adminServer = Bun.serve({
    hostname: config.ADMIN_HOST ?? config.HOST,
    port: opts.adminPort ?? config.ADMIN_PORT,
    fetch: apps.admin.fetch,
  });
  log.info(`admin server listening on ${adminServer.url}`);

  opts.signal?.addEventListener("abort", () => {
    publicServer.stop();
    adminServer.stop();
  });

  return { public: publicServer, admin: adminServer };
};

if (import.meta.main) {
  run();
}
