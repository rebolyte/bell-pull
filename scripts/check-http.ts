type Status = number | null;
export type HttpCheck = {
  name: string;
  url: string;
  init?: RequestInit;
  pass: (s: Status) => boolean;
};
type CheckResult = { name: string; pass: boolean; detail: string };

const post: RequestInit = { method: "POST", body: "{}" };

export const publicChecks = (base: string): HttpCheck[] => [
  { name: "health", url: `${base}/health`, pass: (s) => s === 200 },
  { name: "dashboard-not-public", url: `${base}/dashboard`, pass: (s) => s === 404 },
];

export const httpChecks = (base: string): HttpCheck[] => [
  ...publicChecks(base),
  { name: "webhook-auth", url: `${base}/webhook/telegram`, init: post, pass: (s) => s === 401 },
  {
    name: "ingest-auth",
    url: `${base}/api/plugins/apple-health/ingest`,
    init: post,
    pass: (s) => s === 401 || s === 404,
  },
  ...(process.env.CHECK_ADMIN_PORTS ?? "8001,8084").split(",").map((port) => ({
    name: `admin-port-${port}-closed`,
    url: `http://${new URL(base).hostname}:${port}/dashboard`,
    pass: (s: Status) => s === null,
  })),
];

export const runHttpCheck = async (check: HttpCheck): Promise<CheckResult> => {
  const s = await fetch(check.url, {
    ...check.init,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  }).then(
    (response) => response.status,
    () => null,
  );
  return { name: check.name, pass: check.pass(s), detail: `got ${s ?? "no response"}` };
};

export const report = (results: CheckResult[], sanitize = (output: string) => output) => {
  const lines = results.map((r) => (r.pass ? `PASS ${r.name}` : `FAIL ${r.name}: ${r.detail}`));
  console.log(sanitize(lines.join("\n")));
  process.exitCode = results.every((r) => r.pass) ? 0 : 1;
};

if (import.meta.main) {
  const base = process.env.PUBLIC_URL?.replace(/\/+$/, "") ?? "";
  if (!/^https?:\/\//i.test(base) || !URL.canParse(base)) {
    console.error("PUBLIC_URL must be a valid HTTP or HTTPS URL");
    process.exit(1);
  }
  report(await Promise.all(httpChecks(base).map(runHttpCheck)));
}
