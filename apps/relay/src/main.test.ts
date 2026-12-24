import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the live image rejects legacy service settings before opening a listener", async () => {
  const marker = "synthetic-legacy-credential";
  const proc = Bun.spawn([process.execPath, "--no-env-file", fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: {
      BOSUN_RELAY_DATABASE_URL: `postgres://${marker}@127.0.0.1:9/bosun`,
      BOSUN_RELAY_ORIGIN: "https://legacy.example.invalid",
      BETTER_AUTH_SECRET: marker,
      BOSUN_ACCOUNT_ORIGIN: "https://account.example.invalid",
      BOSUN_LIVE_RELAY_ORIGIN: "wss://live.example.invalid",
      BOSUN_RELAY_PUBLIC_KEYS_FILE: "/nonexistent/public-keys.json",
    },
    stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ]);
  expect(code).toBe(1);
  expect(stderr).toContain("Remove legacy variables: BOSUN_RELAY_DATABASE_URL, BOSUN_RELAY_ORIGIN, BETTER_AUTH_SECRET");
  expect(stderr).not.toContain(marker);
  expect(stdout).toBe("");
});

test("the live relay accepts BOSUN_API_ORIGIN and rejects conflicting BOSUN_API_ORIGIN / BOSUN_ACCOUNT_ORIGIN", async () => {
  const proc = Bun.spawn([process.execPath, "--no-env-file", fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: {
      BOSUN_API_ORIGIN: "https://api.example.invalid",
      BOSUN_ACCOUNT_ORIGIN: "https://account.example.invalid",
      BOSUN_LIVE_RELAY_ORIGIN: "wss://live.example.invalid",
      BOSUN_RELAY_PUBLIC_KEYS_FILE: "/nonexistent/public-keys.json",
    },
    stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).toBe(1);
  expect(stderr).toContain("Conflicting settings for BOSUN_API_ORIGIN and BOSUN_ACCOUNT_ORIGIN");
  expect(stderr).not.toContain("https://api.example.invalid");
});
