import type { Hono } from "hono";
import { makeServers } from "../../src/server.ts";
import { plugins } from "../../src/plugins/registry.ts";
import { BOT_SENDER_ID, BOT_SENDER_NAME } from "../../src/plugins/telegram/lib.ts";
import type { AppConfig } from "../../src/services/config.ts";
import type { HonoEnv } from "../../src/types/index.ts";
import { createTestDb } from "../../src/utils/harness.ts";
import { buildTestContainer } from "../fixtures/container.ts";
import { testConfig } from "../fixtures/config.ts";
import { makeDashboard } from "./dashboard.ts";
import { runConversation } from "./conversation.ts";
import { makeFakeClaude, SENDER } from "./fake-claude.ts";
import { makeFakeTelegram } from "./fake-telegram.ts";
import type { Step } from "./steps.ts";

type MemorySeed = { id?: number; text: string; date?: string | null; source?: string };

export type StartAppOptions = {
  settings?: Record<string, Record<string, unknown>>;
  memories?: MemorySeed[];
  messages?: Step[];
  config?: Partial<AppConfig>;
};

const USER_ID = 456;

const webhook = (app: Hono<HonoEnv>, chatId: string, text: string) =>
  app.request("/webhook/telegram", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(chatId), type: "private", first_name: SENDER },
        from: { id: USER_ID, is_bot: false, first_name: SENDER },
        text,
      },
    }),
  });

export const startApp = async (opts: StartAppOptions = {}) => {
  const config = { ...testConfig, ...opts.config };
  const chatId = config.TELEGRAM_CHAT_ID;
  const db = await createTestDb();
  const claude = makeFakeClaude();
  const telegram = makeFakeTelegram();
  const container = buildTestContainer({
    db,
    config,
    anthropic: claude.client,
    telegram: telegram.runtime,
  });

  for (const [name, partial] of Object.entries(opts.settings ?? {})) {
    const schema = plugins.find((p) => p.name === name)?.configSchema;
    (
      await container.plugins.setConfig(name, schema ? schema.parse(partial) : partial)
    )._unsafeUnwrap();
  }
  if (opts.memories?.length) await db.insertInto("memories").values(opts.memories).execute();
  for (const step of opts.messages ?? []) {
    if (step.kind !== "user" && step.kind !== "says") {
      throw new Error(`messages can hold user(...) and says(...) only, got ${step.kind}`);
    }
    (
      await container.messages.storeChatMessage({
        chatId,
        senderId: step.kind === "user" ? String(USER_ID) : BOT_SENDER_ID,
        senderName: step.kind === "user" ? SENDER : BOT_SENDER_NAME,
        message: step.text,
        isBot: step.kind === "says",
      })
    )._unsafeUnwrap();
  }

  const apps = await makeServers(container, { enableCrons: false });
  const env = { claude, telegram, chatId };
  const dashboard = makeDashboard({ admin: apps.admin, container, plugins });

  return {
    telegram: {
      conversation: (...steps: Step[]) =>
        runConversation(
          env,
          steps,
          async (turn) => {
            const res = await webhook(apps.public, chatId, turn.user!);
            return res.status === 200
              ? []
              : [`webhook answered ${res.status}: ${await res.text()}`];
          },
          { cached: true, withUser: true },
        ),
    },
    claude: {
      get saw() {
        return claude.saw;
      },
    },
    memories: () => db.selectFrom("memories").selectAll().orderBy("id").execute(),
    dashboard: {
      save: dashboard.save,
      settings: dashboard.settings,
      runJob: (job: string, ...steps: Step[]) =>
        runConversation(env, steps, () => dashboard.runJobRoute(job), {
          cached: false,
          withUser: false,
        }),
    },
    [Symbol.asyncDispose]: () => db.destroy(),
  };
};

export type App = Awaited<ReturnType<typeof startApp>>;
