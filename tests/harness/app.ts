import { makeServers } from "../../src/server.ts";
import { plugins } from "../../src/plugins/registry.ts";
import { BOT_SENDER_ID, BOT_SENDER_NAME } from "../../src/plugins/telegram/lib.ts";
import type { AppConfig } from "../../src/services/config.ts";
import type { Container } from "../../src/types/index.ts";
import { createTestDb } from "../../src/utils/harness.ts";
import { testConfig } from "../fixtures/config.ts";
import { buildTestContainer } from "../fixtures/container.ts";
import { runConversation } from "./conversation.ts";
import { makeDashboard } from "./dashboard.ts";
import { makeFakeClaude, SENDER } from "./fake-claude.ts";
import { makeFakeTelegram } from "./fake-telegram.ts";
import { says, user, type Step } from "./script.ts";

type MemorySeed = { id?: number; text: string; date?: string | null; source?: string };
type MetricSeed = { metric: string; date: string; value: number; unit?: string; source: string };

export type StartAppOptions = {
  settings?: Record<string, Record<string, unknown>>;
  memories?: MemorySeed[];
  metrics?: MetricSeed[];
  messages?: Step[];
  config?: Partial<AppConfig>;
  sql?: string[];
  memory?: Partial<Container["memory"]>;
  failSends?: number;
};

const USER_ID = 456;
const STRANGER_CHAT = "999000";

export const startApp = async (opts: StartAppOptions = {}) => {
  const config = { ...testConfig, ...opts.config };
  const chatId = config.TELEGRAM_CHAT_ID;
  const db = await createTestDb();
  const claude = makeFakeClaude();
  const telegram = makeFakeTelegram({ failSends: opts.failSends });
  const base = buildTestContainer({
    db,
    config,
    anthropic: claude.client,
    telegram: telegram.runtime,
  });
  const container: Container = { ...base, memory: { ...base.memory, ...opts.memory } };

  for (const [name, partial] of Object.entries(opts.settings ?? {})) {
    const schema = plugins.find((p) => p.name === name)?.configSchema;
    (
      await container.plugins.setConfig(name, schema ? schema.parse(partial) : partial)
    )._unsafeUnwrap();
  }
  if (opts.memories?.length) await db.insertInto("memories").values(opts.memories).execute();
  (await container.metrics.record(opts.metrics ?? []))._unsafeUnwrap();
  for (const statement of opts.sql ?? [])
    await db.executeQuery({ sql: statement, parameters: [] } as never);
  for (const step of opts.messages ?? []) {
    if (step.kind !== "user" && step.kind !== "says")
      throw new Error("messages hold user(...) and says(...) only");
    const isBot = step.kind === "says";
    (
      await container.messages.storeChatMessage({
        chatId,
        senderId: isBot ? BOT_SENDER_ID : String(USER_ID),
        senderName: isBot ? BOT_SENDER_NAME : SENDER,
        message: step.text,
        isBot,
      })
    )._unsafeUnwrap();
  }

  const apps = await makeServers(container, { enableCrons: false });
  const env = { claude, telegram, chatId };
  const dashboard = makeDashboard({ admin: apps.admin, container, plugins });

  const postUpdate = (text: string, from = chatId) =>
    apps.public.request("/webhook/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(from), type: "private", first_name: SENDER },
          from: { id: USER_ID, is_bot: false, first_name: SENDER },
          text,
        },
      }),
    });

  return {
    container,
    telegram: {
      attempts: telegram.attempts,
      conversation: (...steps: Step[]) =>
        runConversation(
          env,
          steps,
          async (turn) => {
            const res =
              turn.stranger === undefined
                ? await postUpdate(turn.user!)
                : await postUpdate(turn.stranger, STRANGER_CHAT);
            return res.status === 200
              ? []
              : [`webhook answered ${res.status}: ${await res.text()}`];
          },
          { chat: true },
        ),
    },
    claude: {
      get saw() {
        return claude.saw;
      },
    },
    memories: () => db.selectFrom("memories").selectAll().orderBy("id").execute(),
    metrics: () => db.selectFrom("metrics").selectAll().orderBy("id").execute(),
    chat: async (): Promise<Step[]> =>
      (await container.messages.getChatHistory({ chatId }))
        ._unsafeUnwrap()
        .map((m) => (m.isBot ? says(m.message) : user(m.message))),
    closeDatabase: () => db.destroy(),
    dashboard: {
      save: dashboard.save,
      settings: dashboard.settings,
      runJob: (job: string, ...steps: Step[]) =>
        runConversation(env, steps, () => dashboard.runJob(job), { chat: false }),
    },
    [Symbol.asyncDispose]: () => db.destroy(),
  };
};

export type App = Awaited<ReturnType<typeof startApp>>;
