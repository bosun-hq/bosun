import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { startRelay } from "../../apps/account/src/server";
import { stagingEmails } from "../../apps/account/src/staging-otp";
import { seedStaging } from "./seed-staging";

test("seeds complete signed first devices and saves verified recovery codes in one private file", async () => {
  const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = portProbe.port!;
  await portProbe.stop(true);
  const scratch = mkdtempSync(join(tmpdir(), "bosun-staging-seed-"));
  const note = join(scratch, "Bosun-测试账号.txt");
  const origin = `http://127.0.0.1:${port}`;
  const endpoint = `ws://127.0.0.1:${port}/ws`;
  const auth = testAccountAuth("open");
  const relay = startRelay({ port, hostname: "127.0.0.1", dbPath: ":memory:", origin: endpoint.slice(0, -3),
    accountAuth: { ...auth.options, origin, stagingFixedOtp: true } });
  try {
    await relay.ready;
    expect(await seedStaging(endpoint, note)).toBe(note);
    expect(statSync(note).mode & 0o777).toBe(0o600);
    expect(existsSync(note + ".seed-state")).toBe(false);
    const contents = await Bun.file(note).text();
    expect(contents.includes(endpoint)).toBe(true);
    expect(stagingEmails.every(email => contents.includes(email))).toBe(true);
    expect(contents.split("\n").filter(line => line.startsWith("恢复码：")).length).toBe(3);
    await expect(seedStaging(endpoint, note)).rejects.toThrow("new output");
    expect(auth.sent.size).toBe(0);
  } finally {
    await relay.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
});
