import { type Context, Hono } from "hono";
import { ResultAsync } from "neverthrow";
import type { AppError } from "../../errors.ts";
import type { Container, HonoEnv, Plugin } from "../../types/index.ts";
import type { PluginInfo } from "../../types/shared.ts";
import { DashboardShell, Layout } from "../components/layout.tsx";
import { FlashMessage } from "../components/flash.tsx";
import { CronLogsList } from "../components/settings/cron-logs.tsx";
import { GeneralSettings } from "../components/settings/general.tsx";
import { MemoriesList } from "../components/settings/memories.tsx";
import { MessagesList } from "../components/settings/messages.tsx";
import { extractFieldsFromSchema } from "../../services/config-schema.ts";
import { type Page, pageWindow, parsePage, toPage } from "../../utils/page.ts";

type DashboardEnv = HonoEnv & { Variables: { plugins: Plugin[] } };

const getPluginsList = async (container: Container, plugins: Plugin[]): Promise<PluginInfo[]> => {
  const configsResult = await container.plugins.listConfigs();
  const configs = configsResult.isOk() ? configsResult.value : [];

  return plugins.map((plugin) => {
    const stored = configs.find((c) => c.pluginName === plugin.name);
    const fields = plugin.configSchema ? extractFieldsFromSchema(plugin.configSchema) : [];

    return {
      name: plugin.name,
      displayName: plugin.displayName ?? plugin.name,
      hasOAuth: !!plugin.oauth,
      configured: !!stored,
      fields,
    };
  });
};

const renderPage = async (c: Context<DashboardEnv>, title: string, content: unknown) => {
  const pluginsList = await getPluginsList(c.get("container"), c.get("plugins"));

  return c.html(
    <Layout title={`Bell Pull - ${title}`}>
      <DashboardShell plugins={pluginsList} currentPath={c.req.path}>
        {content}
      </DashboardShell>
    </Layout>,
  );
};

const renderList = async <T,>(
  c: Context<DashboardEnv>,
  title: string,
  fetchRows: (window: { limit: number; offset: number }) => ResultAsync<T[], AppError>,
  countRows: () => ResultAsync<number, AppError>,
  renderRows: (page: Page<T>) => unknown,
) => {
  const page = parsePage(c.req.query("page"));
  const content = await ResultAsync.combine([fetchRows(pageWindow(page)), countRows()]).match(
    ([rows, total]) => renderRows(toPage(rows, total, page)),
    (error) => <FlashMessage flash="error" message={error.message} />,
  );

  return renderPage(
    c,
    title,
    <div class="settings-screen">
      <h2>{title}</h2>
      {content}
    </div>,
  );
};

export const makeDashboardRoutes = (plugins: Plugin[]) => {
  const dashboard = new Hono<DashboardEnv>();

  dashboard.use("*", async (c, next) => {
    c.set("plugins", plugins);
    await next();
  });

  dashboard.get("/", (c) => c.redirect("/dashboard/general"));

  dashboard.get("/general", (c) =>
    renderPage(c, "General", <GeneralSettings flash={c.req.query("flash")} />),
  );

  dashboard.get("/memories", (c) => {
    const { memory } = c.get("container");
    return renderList(c, "Memories", memory.listMemories, memory.countMemories, (memories) => (
      <MemoriesList memories={memories} />
    ));
  });

  dashboard.delete("/memories/:id", async (c) => {
    const { memory, log } = c.get("container");
    return memory.deleteMemories([Number(c.req.param("id"))]).match(
      () => c.body(null, 200),
      (error) => {
        log.error("Failed to delete memory", { error });
        return c.text(error.message, 500);
      },
    );
  });

  dashboard.get("/messages", (c) => {
    const { messages, config } = c.get("container");
    return renderList(
      c,
      "Messages",
      (window) =>
        messages
          .getChatHistory({ chatId: config.TELEGRAM_CHAT_ID, ...window })
          .map((rows) => rows.toReversed()),
      () => messages.countMessages({ chatId: config.TELEGRAM_CHAT_ID }),
      (page) => <MessagesList messages={page} timezone={config.TIMEZONE} />,
    );
  });

  dashboard.get("/cron-logs", (c) => {
    const { cronLog, config } = c.get("container");
    return renderList(c, "Cron Logs", cronLog.query, cronLog.countRuns, (runs) => (
      <CronLogsList runs={runs} timezone={config.TIMEZONE} />
    ));
  });

  return dashboard;
};
