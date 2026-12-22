import { expect } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { makeServers } from "../../src/server.ts";
import { plugins } from "../../src/plugins/registry.ts";
import type { AppConfig } from "../../src/services/config.ts";
import type { Container } from "../../src/types/index.ts";
import { createTestDb } from "../../src/utils/harness.ts";
import { testConfig } from "../fixtures/config.ts";
import { buildTestContainer } from "../fixtures/container.ts";
import { createMockAnthropic } from "../fixtures/mocks.ts";
import { makeDashboard } from "./dashboard.ts";
import { makeFakeTelegram } from "./fake-telegram.ts";

type MemorySeed = {
  id?: number;
  text: string;
  date?: string | null;
  source?: string;
  externalId?: string;
};
type MetricSeed = { metric: string; date: string; value: number; unit?: string; source: string };

export type StartAppOptions = {
  claude?: (string | Anthropic.Message | Error)[];
  settings?: Record<string, Record<string, unknown>>;
  memories?: MemorySeed[];
  metrics?: MetricSeed[];
  config?: Partial<AppConfig>;
  memory?: Partial<Container["memory"]>;
  failSends?: number;
};

export const SENDER = "TestUser";
export const STRANGER_CHAT = "999000";

export const startApp = async (opts: StartAppOptions = {}) => {
  const config = { ...testConfig, ...opts.config };
  const chatId = config.TELEGRAM_CHAT_ID;
  const db = await createTestDb();
  const claude = createMockAnthropic({
    responses: [...(opts.claude ?? []), new Error("fake Claude: no response scripted")],
  });
  const telegram = makeFakeTelegram({ chatId, failSends: opts.failSends });
  const base = buildTestContainer({
    db,
    config,
    anthropic: claude.client,
    telegram: telegram.runtime,
  });
  const container: Container = { ...base, memory: { ...base.memory, ...opts.memory } };

  for (const [name, partial] of Object.entries(opts.settings ?? {})) {
    const schema = plugins.find((p) => p.name === name)?.configSchema;
    (await container.plugins.setConfig(name, schema?.parse(partial) ?? partial))._unsafeUnwrap();
  }
  if (opts.memories?.length) await db.insertInto("memories").values(opts.memories).execute();
  (await container.metrics.record(opts.metrics ?? []))._unsafeUnwrap();

  const apps = await makeServers(container, { enableCrons: false });

  const updateBody = (text: string, from: string) =>
    JSON.stringify({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(from), type: "private", first_name: SENDER },
        from: { id: 456, is_bot: false, first_name: SENDER },
        text,
      },
    });

  const webhook = (text: string, headers: Record<string, string> = {}) =>
    apps.public.request("/webhook/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: updateBody(text, chatId),
    });

  const send = async (text: string, from = chatId) => {
    const res = await apps.public.request("/webhook/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": config.TELEGRAM_WEBHOOK_SECRET,
      },
      body: updateBody(text, from),
    });
    expect(res.status).toBe(200);
  };

  return {
    db,
    container,
    send,
    webhook,
    admin: apps.admin,
    public: apps.public,
    requests: claude.requests,
    telegram: telegram.state,
    dashboard: makeDashboard(apps.admin),
    memories: () => db.selectFrom("memories").selectAll().orderBy("id").execute(),
    metrics: () => db.selectFrom("metrics").selectAll().orderBy("id").execute(),
    chat: async () =>
      (await container.messages.getChatHistory({ chatId }))
        ._unsafeUnwrap()
        .map((m) => `${m.isBot ? "bot" : "user"}: ${m.message}`),
    settings: async (plugin: string) =>
      (await container.plugins.getConfig<Record<string, unknown>>(plugin))._unsafeUnwrap()?.config,
    [Symbol.asyncDispose]: () => db.destroy(),
  };
};
