import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { honoLogger } from "@logtape/hono";
import { basicAuth } from "hono/basic-auth";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { serveStatic } from "hono/bun";
import type { Container, HonoEnv, ServerApps } from "./types/index.ts";
import { makeApiRoutes } from "./routes/api.tsx";
import { makeDashboardRoutes } from "./routes/dashboard/index.tsx";
import { makePluginRoutes } from "./routes/dashboard/plugins.tsx";
import { plugins } from "./plugins/registry.ts";
import { registerPluginCrons } from "./cron-runner.ts";
import { loadSettings } from "./services/settings.ts";

export interface ServerOptions {
  enableCrons?: boolean;
}

const MAX_PUBLIC_BODY_BYTES = 1024 * 1024;

type BaseAppOptions = { guards: MiddlewareHandler[]; exposeErrors: boolean };

const makeBaseApp = (
  container: Container,
  { guards, exposeErrors }: BaseAppOptions,
): Hono<HonoEnv> => {
  const app = new Hono<HonoEnv>();

  app.use(honoLogger({ category: ["app", "hono"] }));
  guards.forEach((guard) => app.use("*", guard));
  app.use("*", async (c, next) => {
    c.set("container", container);
    await next();
  });

  app.get("/health", (c) => c.json({ status: "healthy", timestamp: new Date().toISOString() }));

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    container.log.error`Error: ${err.message}`;
    return c.json({ error: exposeErrors ? err.message : "internal error" }, 500);
  });

  return app;
};

const parseBasicAuth = (raw: string | undefined) => {
  const i = raw?.indexOf(":") ?? -1;
  return raw && i > 0 ? { username: raw.slice(0, i), password: raw.slice(i + 1) } : null;
};

const skipHealth =
  (guard: MiddlewareHandler): MiddlewareHandler =>
  (c, next) =>
    c.req.path === "/health" ? next() : guard(c, next);

export const makeServers = async (
  container: Container,
  opts: ServerOptions = { enableCrons: true },
): Promise<ServerApps> => {
  await loadSettings(container);

  const adminAuth = parseBasicAuth(container.config.ADMIN_BASIC_AUTH);
  const publicApp = makeBaseApp(container, {
    guards: [cors(), bodyLimit({ maxSize: MAX_PUBLIC_BODY_BYTES })],
    exposeErrors: false,
  });
  const adminApp = makeBaseApp(container, {
    guards: [csrf(), ...(adminAuth ? [skipHealth(basicAuth(adminAuth))] : [])],
    exposeErrors: true,
  });

  const staticRoot = new URL("./static", import.meta.url).pathname;
  adminApp.use(
    "/static/*",
    serveStatic({
      root: staticRoot,
      rewriteRequestPath: (path) => path.replace(/^\/static\/?/, ""),
    }),
  );

  adminApp.get("/", (c) => c.redirect("/dashboard"));

  const enableCrons = opts.enableCrons !== false;

  adminApp.route("/api", makeApiRoutes());
  adminApp.route("/dashboard", makeDashboardRoutes(plugins, { enableCrons }));
  adminApp.route("/dashboard/plugins", makePluginRoutes(plugins, { enableCrons }));

  const apps: ServerApps = { public: publicApp, admin: adminApp };

  for (const plugin of plugins) {
    plugin.init?.(apps, container);

    if (enableCrons) {
      await registerPluginCrons(plugin, container);
    }
  }

  publicApp.notFound((c) => c.json({ error: "Not Found" }, 404));
  adminApp.notFound((c) => c.json({ error: "Not Found" }, 404));

  return apps;
};
