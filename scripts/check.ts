import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";
import {
  buildWebhookUrl,
  TelegramResponseSchema,
  WebhookInfoSchema,
  type FetchFn,
  type Outcome,
} from "./set-webhook.ts";

const EnvSchema = z.object({
  PUBLIC_URL: z.url("PUBLIC_URL must be a valid URL").min(1, "PUBLIC_URL required"),
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN required"),
  TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
  CHECK_ADMIN_PORTS: z.string().optional(),
});

export type CheckEnv = {
  publicUrl: string;
  token: string;
  secret: string | undefined;
  adminPorts: string[];
};

export type CheckResult = { name: string; ok: boolean; detail?: string };

const TIMEOUT_MS = 5000;
const ERROR_WINDOW_S = 3600;
const MAX_PENDING = 10;
const DEFAULT_PORTS = "8001,8084";

export const parsePorts = (raw: string): string[] =>
  raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => /^\d+$/.test(p));

export const parseEnv = (env: Record<string, string | undefined>): Result<CheckEnv, string> => {
  const parsed = EnvSchema.safeParse({
    PUBLIC_URL: env.PUBLIC_URL,
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: env.TELEGRAM_WEBHOOK_SECRET,
    CHECK_ADMIN_PORTS: env.CHECK_ADMIN_PORTS,
  });
  return parsed.success
    ? ok({
        publicUrl: parsed.data.PUBLIC_URL.replace(/\/+$/, ""),
        token: parsed.data.TELEGRAM_BOT_TOKEN,
        secret: parsed.data.TELEGRAM_WEBHOOK_SECRET || undefined,
        adminPorts: parsePorts(parsed.data.CHECK_ADMIN_PORTS || DEFAULT_PORTS),
      })
    : err(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"));
};

export const sanitize = (text: string, env: CheckEnv): string =>
  [env.token, env.secret]
    .filter((s): s is string => !!s)
    .reduce((acc, s) => acc.split(s).join("***"), text);

const errorMessage = (e: unknown, env: CheckEnv): string =>
  sanitize(e instanceof Error ? e.message : String(e), env);

const probe = (
  fetchFn: FetchFn,
  env: CheckEnv,
  url: string,
  init: RequestInit = {},
): ResultAsync<Response, string> =>
  ResultAsync.fromPromise(
    (async () =>
      fetchFn(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }))(),
    (e) => errorMessage(e, env),
  );

const pass = (name: string, detail?: string): CheckResult => ({ name, ok: true, detail });
const fail = (name: string, detail: string): CheckResult => ({ name, ok: false, detail });

const is2xx = (status: number): boolean => status >= 200 && status < 300;

export const evalHealth = async (res: Response): Promise<CheckResult> => {
  if (res.status !== 200) return fail("health", `status ${res.status}`);
  const body = await res.json().catch(() => null);
  const parsed = z.object({ status: z.string() }).safeParse(body);
  return parsed.success && parsed.data.status === "healthy"
    ? pass("health")
    : fail("health", "body status not healthy");
};

export const evalWebhookInfo = (
  result: unknown,
  expectedUrl: string,
  nowMs: number,
): CheckResult => {
  const parsed = WebhookInfoSchema.safeParse(result);
  if (!parsed.success) return fail("telegram-webhook", "unexpected getWebhookInfo result");
  const info = parsed.data;
  const recentError =
    info.last_error_date !== undefined && nowMs / 1000 - info.last_error_date < ERROR_WINDOW_S;
  const issues = [
    ...(info.url === expectedUrl ? [] : [`url is "${info.url ?? ""}", expected "${expectedUrl}"`]),
    ...(recentError ? [`recent error: ${info.last_error_message ?? "unknown"}`] : []),
    ...((info.pending_update_count ?? 0) > MAX_PENDING
      ? [`pending_update_count ${info.pending_update_count} > ${MAX_PENDING} (warn)`]
      : []),
  ];
  return issues.length === 0
    ? pass("telegram-webhook")
    : fail("telegram-webhook", issues.join("; "));
};

export const evalUnauthorized = (
  name: string,
  status: number,
  acceptMissing: boolean,
  failMessage: string,
): CheckResult => {
  if (status === 401) return pass(name);
  if (acceptMissing && status === 404) return pass(name, "plugin route missing");
  return is2xx(status) ? fail(name, failMessage) : fail(name, `expected 401, got ${status}`);
};

export const evalPublicDashboard = (status: number): CheckResult =>
  status === 200 ? fail("dashboard-public", "dashboard served publicly") : pass("dashboard-public");

export const adminUrl = (publicUrl: string, port: string): string =>
  `http://${new URL(publicUrl).hostname}:${port}/dashboard`;

export const evalAdminPort = (port: string, outcome: Result<number, string>): CheckResult => {
  const name = `admin-port-${port}`;
  return outcome.match(
    (status) => (is2xx(status) ? fail(name, `admin reachable publicly on :${port}`) : pass(name)),
    () => pass(name, "unreachable"),
  );
};

const withProbe = async (
  fetchFn: FetchFn,
  env: CheckEnv,
  name: string,
  url: string,
  init: RequestInit,
  evaluate: (res: Response) => CheckResult | Promise<CheckResult>,
): Promise<CheckResult> => {
  const res = await probe(fetchFn, env, url, init);
  return res.isOk() ? evaluate(res.value) : fail(name, res.error);
};

const checkHealth = (fetchFn: FetchFn, env: CheckEnv) =>
  withProbe(fetchFn, env, "health", `${env.publicUrl}/health`, { method: "GET" }, evalHealth);

const checkTelegram = (fetchFn: FetchFn, env: CheckEnv, nowMs: number) =>
  withProbe(
    fetchFn,
    env,
    "telegram-webhook",
    `https://api.telegram.org/bot${env.token}/getWebhookInfo`,
    { method: "GET" },
    async (res) => {
      const json = await res.json().catch(() => null);
      const parsed = TelegramResponseSchema.safeParse(json);
      if (!parsed.success) return fail("telegram-webhook", "unexpected response from Telegram");
      if (!parsed.data.ok) {
        return fail("telegram-webhook", sanitize(parsed.data.description ?? "unknown error", env));
      }
      return evalWebhookInfo(parsed.data.result, buildWebhookUrl(env.publicUrl), nowMs);
    },
  );

const postEmpty: RequestInit = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
};

const checkWebhookAuth = (fetchFn: FetchFn, env: CheckEnv) =>
  withProbe(fetchFn, env, "webhook-auth", buildWebhookUrl(env.publicUrl), postEmpty, (res) =>
    evalUnauthorized("webhook-auth", res.status, false, "webhook accepts unauthenticated requests"),
  );

const checkPluginAuth = (fetchFn: FetchFn, env: CheckEnv) =>
  withProbe(
    fetchFn,
    env,
    "plugin-auth",
    `${env.publicUrl}/api/plugins/apple-health/ingest`,
    postEmpty,
    (res) =>
      evalUnauthorized(
        "plugin-auth",
        res.status,
        true,
        "plugin ingest accepts unauthenticated requests",
      ),
  );

const checkPublicDashboard = (fetchFn: FetchFn, env: CheckEnv) =>
  withProbe(
    fetchFn,
    env,
    "dashboard-public",
    `${env.publicUrl}/dashboard`,
    { method: "GET" },
    (res) => evalPublicDashboard(res.status),
  );

const checkAdminPort = (fetchFn: FetchFn, env: CheckEnv, port: string): Promise<CheckResult> =>
  probe(fetchFn, env, adminUrl(env.publicUrl, port), { method: "GET" })
    .map((res) => res.status)
    .match(
      (code) => evalAdminPort(port, ok(code)),
      (e) => evalAdminPort(port, err(e)),
    );

export const formatResult = (r: CheckResult): string =>
  `${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `: ${r.detail}` : ""}`;

export const summarize = (results: CheckResult[]): Outcome => {
  const failed = results.filter((r) => !r.ok).length;
  return {
    code: failed === 0 ? 0 : 1,
    lines: [...results.map(formatResult), `${results.length - failed} passed, ${failed} failed`],
  };
};

export const runChecks = (env: CheckEnv, fetchFn: FetchFn, nowMs: number): Promise<CheckResult[]> =>
  Promise.all([
    checkHealth(fetchFn, env),
    checkTelegram(fetchFn, env, nowMs),
    checkWebhookAuth(fetchFn, env),
    checkPluginAuth(fetchFn, env),
    checkPublicDashboard(fetchFn, env),
    ...env.adminPorts.map((port) => checkAdminPort(fetchFn, env, port)),
  ]);

export const run = async (
  rawEnv: Record<string, string | undefined>,
  _argv: string[],
  fetchFn: FetchFn,
  nowMs: number = Date.now(),
): Promise<Outcome> => {
  const parsed = parseEnv(rawEnv);
  if (parsed.isErr()) return { code: 1, lines: [parsed.error] };
  return summarize(await runChecks(parsed.value, fetchFn, nowMs));
};

if (import.meta.main) {
  const outcome = await run(process.env, process.argv.slice(2), fetch);
  console.log(outcome.lines.join("\n"));
  process.exit(outcome.code);
}
