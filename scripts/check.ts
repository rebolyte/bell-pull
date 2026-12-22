export {};

const base = process.env.PUBLIC_URL?.replace(/\/+$/, "") ?? "";
if (!/^https?:\/\//i.test(base) || !URL.canParse(base)) {
  console.error("PUBLIC_URL must be a valid HTTP or HTTPS URL");
  process.exit(1);
}

const status = await fetch(`${base}/health`, {
  redirect: "manual",
  signal: AbortSignal.timeout(5000),
}).then(
  (response) => response.status,
  () => null,
);

if (status === 200) {
  console.log("PASS /health");
} else {
  console.error(`FAIL /health: ${status === null ? "no response" : `HTTP ${status}`}`);
  process.exitCode = 1;
}
