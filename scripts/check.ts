import { ResultAsync } from "neverthrow";
import { z } from "zod";
import { Env, redact, telegram, webhookUrl } from "./set-webhook.ts";

type Status = number | null;
type HttpCheck = { name: string; url: string; init?: RequestInit; pass: (s: Status) => boolean };
type WebhookInfo = {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
};

const post: RequestInit = { method: "POST", body: "{}" };

export const httpChecks = (base: string, adminPorts: string[]): HttpCheck[] => [
  { name: "health", url: `${base}/health`, pass: (s) => s === 200 },
  { name: "webhook-auth", url: webhookUrl(base), init: post, pass: (s) => s === 401 },
  {
    name: "ingest-auth",
    url: `${base}/api/plugins/apple-health/ingest`,
    init: post,
    pass: (s) => s === 401 || s === 404,
  },
  { name: "dashboard-not-public", url: `${base}/dashboard`, pass: (s) => s === 404 },
  ...adminPorts.map((port) => ({
    name: `admin-port-${port}-closed`,
    url: `http://${new URL(base).hostname}:${port}/dashboard`,
    pass: (s: Status) => s === null || s >= 300,
  })),
];

export const webhookIssues = (info: WebhookInfo, expectedUrl: string, nowS: number) => [
  ...(info.url === expectedUrl ? [] : [`url is "${info.url}"`]),
  ...(info.last_error_date && nowS - info.last_error_date < 3600
    ? [`recent error: ${info.last_error_message}`]
    : []),
  ...(info.pending_update_count > 10 ? [`${info.pending_update_count} pending updates`] : []),
];

const status = ({ url, init }: HttpCheck) =>
  ResultAsync.fromPromise(
    fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(5000) }),
    String,
  )
    .map((res) => res.status as Status)
    .unwrapOr(null);

if (import.meta.main) {
  const env = Env.pick({ PUBLIC_URL: true, TELEGRAM_BOT_TOKEN: true }).safeParse(process.env);
  if (!env.success) {
    console.error(z.prettifyError(env.error));
    process.exit(1);
  }
  const token = env.data.TELEGRAM_BOT_TOKEN;
  const base = env.data.PUBLIC_URL.replace(/\/+$/, "");
  const ports = (process.env.CHECK_ADMIN_PORTS ?? "8001,8084").split(",");

  const results = await Promise.all([
    ...httpChecks(base, ports).map(async (check) => {
      const s = await status(check);
      return { name: check.name, pass: check.pass(s), detail: `got ${s ?? "no response"}` };
    }),
    telegram(token, "getWebhookInfo")
      .map((info) => webhookIssues(info as WebhookInfo, webhookUrl(base), Date.now() / 1000))
      .match(
        (issues) => ({ name: "telegram-webhook", pass: !issues.length, detail: issues.join("; ") }),
        (e) => ({ name: "telegram-webhook", pass: false, detail: e }),
      ),
  ]);

  const lines = results.map((r) => (r.pass ? `PASS ${r.name}` : `FAIL ${r.name}: ${r.detail}`));
  console.log(redact(lines.join("\n"), [token]));
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}
