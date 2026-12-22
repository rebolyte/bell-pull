import { ResultAsync } from "neverthrow";
import { z } from "zod";
import { Env, redact, telegram, webhookUrl } from "./set-webhook.ts";

type Status = number | null;
type HttpCheck = { name: string; url: string; init?: RequestInit; pass: (s: Status) => boolean };
type CheckResult = { name: string; pass: boolean; detail: string };
type WebhookInfo = {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
};

const post: RequestInit = { method: "POST", body: "{}" };

const publicChecks = (base: string): HttpCheck[] => [
  { name: "health", url: `${base}/health`, pass: (s) => s === 200 },
  { name: "dashboard-not-public", url: `${base}/dashboard`, pass: (s) => s === 404 },
];

export const httpChecks = (base: string, adminPorts: string[]): HttpCheck[] => [
  ...publicChecks(base),
  { name: "webhook-auth", url: webhookUrl(base), init: post, pass: (s) => s === 401 },
  {
    name: "ingest-auth",
    url: `${base}/api/plugins/apple-health/ingest`,
    init: post,
    pass: (s) => s === 401 || s === 404,
  },
  ...adminPorts.map((port) => ({
    name: `admin-port-${port}-closed`,
    url: `http://${new URL(base).hostname}:${port}/dashboard`,
    pass: (s: Status) => s === null,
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
    (error) => (error instanceof Error ? error.name : "request failed"),
  ).match(
    (res) => ({ status: res.status, detail: `got ${res.status}` }),
    (error) => ({ status: null, detail: `no HTTP response (${error})` }),
  );

const runHttpCheck = async (check: HttpCheck): Promise<CheckResult> => {
  const response = await status(check);
  return { name: check.name, pass: check.pass(response.status), detail: response.detail };
};

const report = (results: CheckResult[], secrets: string[] = []) => {
  const lines = results.map((r) => (r.pass ? `PASS ${r.name}` : `FAIL ${r.name}: ${r.detail}`));
  console.log(redact(lines.join("\n"), secrets));
  process.exitCode = results.every((r) => r.pass) ? 0 : 1;
};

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

const checkTelegram = (token: string, base: string): Promise<CheckResult> =>
  telegram(token, "getWebhookInfo")
    .map((info) => webhookIssues(info as WebhookInfo, webhookUrl(base), Date.now() / 1000))
    .match(
      (issues) => ({ name: "telegram-webhook", pass: !issues.length, detail: issues.join("; ") }),
      (error) => ({ name: "telegram-webhook", pass: false, detail: error }),
    );

const checkDeployment = async (mode: "all" | "http" | "telegram") => {
  const schema = Env.pick({ PUBLIC_URL: true, TELEGRAM_BOT_TOKEN: true });
  const env = (mode === "http" ? schema.partial({ TELEGRAM_BOT_TOKEN: true }) : schema).safeParse(
    mode === "http" ? { PUBLIC_URL: process.env.PUBLIC_URL } : process.env,
  );
  if (!env.success) {
    console.error(z.prettifyError(env.error));
    process.exit(1);
  }
  const token = env.data.TELEGRAM_BOT_TOKEN;
  const base = env.data.PUBLIC_URL.replace(/\/+$/, "");
  const ports = (process.env.CHECK_ADMIN_PORTS ?? "8001,8084").split(",");

  const checks = mode === "telegram" ? [] : httpChecks(base, ports).map(runHttpCheck);
  if (mode !== "http" && token) checks.push(checkTelegram(token, base));
  report(await Promise.all(checks), token ? [token] : []);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--local")) await checkLocal();
  else if (args.includes("--http-only")) await checkDeployment("http");
  else if (args.includes("--telegram-only")) await checkDeployment("telegram");
  else await checkDeployment("all");
}
