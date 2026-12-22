export {};

const base = process.env.PUBLIC_URL?.replace(/\/+$/, "") ?? "";
if (!/^https?:\/\//i.test(base) || !URL.canParse(base)) {
  console.error("PUBLIC_URL must be a valid HTTP or HTTPS URL");
  process.exit(1);
}

for (let attempt = 1; attempt <= 5; attempt++) {
  const status = await fetch(`${base}/health`, {
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  }).then(
    (response) => response.status,
    () => null,
  );

  if (status === 200) {
    console.log("PASS /health");
    process.exit(0);
  }
  console.error(
    `FAIL /health (${attempt}/5): ${status === null ? "no response" : `HTTP ${status}`}`,
  );
  if (attempt < 5) await Bun.sleep(3000);
}
process.exitCode = 1;
