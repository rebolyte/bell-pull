import { z } from "zod";
import { type HttpCheck, httpChecks, publicChecks, report, runHttpCheck } from "./check-http.ts";
import { Env, redact, telegram, webhookUrl } from "./set-webhook.ts";

type WebhookInfo = {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
};

export const webhookIssues = (info: WebhookInfo, expectedUrl: string, nowS: number) => [
  ...(info.url === expectedUrl ? [] : [`url is "${info.url}"`]),
  ...(info.last_error_date && nowS - info.last_error_date < 3600
    ? [`recent error: ${info.last_error_message}`]
    : []),
  ...(info.pending_update_count > 10 ? [`${info.pending_update_count} pending updates`] : []),
];

const checkLocal = async () => {
  const publicUrl = `http://127.0.0.1:${Number(process.env.PUBLIC_PORT || 8000)}`;
  const adminUrl = `http://127.0.0.1:${Number(process.env.ADMIN_PORT || 8001)}`;
  const checks: HttpCheck[] = [
    ...publicChecks(publicUrl),
    { name: "admin-health", url: `${adminUrl}/health`, pass: (s) => s === 200 },
    { name: "admin-dashboard", url: `${adminUrl}/dashboard/general`, pass: (s) => s === 200 },
  ];
  report(await Promise.all(checks.map(runHttpCheck)));
};

const checkTelegram = (token: string, base: string) =>
  telegram(token, "getWebhookInfo")
    .map((info) => webhookIssues(info as WebhookInfo, webhookUrl(base), Date.now() / 1000))
    .match(
      (issues) => ({ name: "telegram-webhook", pass: !issues.length, detail: issues.join("; ") }),
      (error) => ({ name: "telegram-webhook", pass: false, detail: error }),
    );

const checkDeployment = async (telegramOnly: boolean) => {
  const env = Env.pick({ PUBLIC_URL: true, TELEGRAM_BOT_TOKEN: true }).safeParse(process.env);
  if (!env.success) {
    console.error(z.prettifyError(env.error));
    process.exit(1);
  }
  const token = env.data.TELEGRAM_BOT_TOKEN;
  const base = env.data.PUBLIC_URL.replace(/\/+$/, "");
  const checks = telegramOnly ? [] : httpChecks(base).map(runHttpCheck);
  checks.push(checkTelegram(token, base));
  report(await Promise.all(checks), (output) => redact(output, [token]));
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--local")) await checkLocal();
  else await checkDeployment(args.includes("--telegram-only"));
}
