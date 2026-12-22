import { err, ok, ResultAsync } from "neverthrow";
import { z } from "zod";

export const Env = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[\w-]{1,256}$/),
  PUBLIC_URL: z.url(),
});

type TelegramResponse = { ok: boolean; description?: string; result?: unknown };

export const webhookUrl = (publicUrl: string) =>
  `${publicUrl.replace(/\/+$/, "")}/webhook/telegram`;

export const redact = (text: string, secrets: string[]) =>
  secrets.reduce((acc, s) => acc.replaceAll(s, "***"), text);

export const telegram = (token: string, method: string, body?: object) =>
  ResultAsync.fromPromise(
    fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    }).then((res) => res.json() as Promise<TelegramResponse>),
    String,
  ).andThen((res) => (res.ok ? ok(res.result) : err(res.description ?? "unknown error")));

if (import.meta.main) {
  const env = Env.safeParse(process.env);
  if (!env.success) {
    console.error(z.prettifyError(env.error));
    process.exit(1);
  }
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, PUBLIC_URL } = env.data;
  const url = webhookUrl(PUBLIC_URL);
  if (process.argv.includes("--dry-run")) {
    console.log(`would set webhook to ${url}`);
    process.exit(0);
  }
  const result = await telegram(token, "setWebhook", { url, secret_token: secret }).andThen(() =>
    telegram(token, "getWebhookInfo"),
  );
  const output = result.match(
    (info) => `webhook set\n${JSON.stringify(info, null, 2)}`,
    (e) => `setWebhook failed: ${e}`,
  );
  console.log(redact(output, [token, secret]));
  process.exit(result.isOk() ? 0 : 1);
}
