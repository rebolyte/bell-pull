import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

const EnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN required"),
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .min(1, "TELEGRAM_WEBHOOK_SECRET required")
    .regex(/^[A-Za-z0-9_-]{1,256}$/, "TELEGRAM_WEBHOOK_SECRET must match [A-Za-z0-9_-]{1,256}"),
  PUBLIC_URL: z.url("PUBLIC_URL must be a valid URL").min(1, "PUBLIC_URL required"),
});

export type WebhookEnv = z.infer<typeof EnvSchema>;

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export type Outcome = { code: 0 | 1; lines: string[] };

export const parseEnv = (env: Record<string, string | undefined>): Result<WebhookEnv, string> => {
  const parsed = EnvSchema.safeParse({
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: env.TELEGRAM_WEBHOOK_SECRET,
    PUBLIC_URL: env.PUBLIC_URL,
  });
  return parsed.success
    ? ok(parsed.data)
    : err(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"));
};

export const buildWebhookUrl = (publicUrl: string): string =>
  `${publicUrl.replace(/\/+$/, "")}/webhook/telegram`;

const apiUrl = (token: string, method: string): string =>
  `https://api.telegram.org/bot${token}/${method}`;

export const buildSetWebhookRequest = (env: WebhookEnv): { url: string; init: RequestInit } => ({
  url: apiUrl(env.TELEGRAM_BOT_TOKEN, "setWebhook"),
  init: {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      url: buildWebhookUrl(env.PUBLIC_URL),
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    }),
  },
});

export const buildGetInfoRequest = (env: WebhookEnv): { url: string; init: RequestInit } => ({
  url: apiUrl(env.TELEGRAM_BOT_TOKEN, "getWebhookInfo"),
  init: { method: "GET" },
});

export const sanitize = (text: string, env: WebhookEnv): string =>
  [env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_WEBHOOK_SECRET].reduce(
    (acc, s) => acc.split(s).join("***"),
    text,
  );

export const formatDryRun = (env: WebhookEnv): string[] => [
  `dry run: would set webhook to ${buildWebhookUrl(env.PUBLIC_URL)}`,
  "secret_token: set",
];

export const TelegramResponseSchema = z.object({
  ok: z.boolean(),
  description: z.string().optional(),
  result: z.unknown().optional(),
});

export const WebhookInfoSchema = z.object({
  url: z.string().optional(),
  pending_update_count: z.number().optional(),
  last_error_date: z.number().optional(),
  last_error_message: z.string().optional(),
});

export const formatInfo = (result: unknown): string[] => {
  const parsed = WebhookInfoSchema.safeParse(result);
  if (!parsed.success) return ["webhook info: unavailable"];
  const info = parsed.data;
  return [
    `url: ${info.url ?? ""}`,
    `pending_update_count: ${info.pending_update_count ?? 0}`,
    ...(info.last_error_message ? [`last_error_message: ${info.last_error_message}`] : []),
    ...(info.last_error_date
      ? [`last_error_date: ${new Date(info.last_error_date * 1000).toISOString()}`]
      : []),
  ];
};

const callTelegram = (
  fetchFn: FetchFn,
  env: WebhookEnv,
  req: { url: string; init: RequestInit },
): ResultAsync<z.infer<typeof TelegramResponseSchema>, string> =>
  ResultAsync.fromPromise(
    fetchFn(req.url, req.init).then((r) => r.json()),
    (e) => sanitize(e instanceof Error ? e.message : String(e), env),
  ).andThen((json) => {
    const parsed = TelegramResponseSchema.safeParse(json);
    return parsed.success ? ok(parsed.data) : err("unexpected response from Telegram");
  });

export const setWebhook = async (env: WebhookEnv, fetchFn: FetchFn): Promise<Outcome> => {
  const set = await callTelegram(fetchFn, env, buildSetWebhookRequest(env));
  if (set.isErr()) return { code: 1, lines: [`setWebhook failed: ${set.error}`] };
  if (!set.value.ok) {
    const desc = sanitize(set.value.description ?? "unknown error", env);
    return { code: 1, lines: [`setWebhook failed: ${desc}`] };
  }
  const info = await callTelegram(fetchFn, env, buildGetInfoRequest(env));
  const infoLines = info.match(
    (v) =>
      v.ok
        ? formatInfo(v.result)
        : [`getWebhookInfo failed: ${sanitize(v.description ?? "unknown error", env)}`],
    (e) => [`getWebhookInfo failed: ${e}`],
  );
  return { code: 0, lines: ["webhook set", ...infoLines] };
};

export const run = async (
  rawEnv: Record<string, string | undefined>,
  argv: string[],
  fetchFn: FetchFn,
): Promise<Outcome> => {
  const parsed = parseEnv(rawEnv);
  if (parsed.isErr()) return { code: 1, lines: [parsed.error] };
  return argv.includes("--dry-run")
    ? { code: 0, lines: formatDryRun(parsed.value) }
    : setWebhook(parsed.value, fetchFn);
};

if (import.meta.main) {
  const outcome = await run(process.env, process.argv.slice(2), fetch);
  console.log(outcome.lines.join("\n"));
  process.exit(outcome.code);
}
