import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../../apps/account/src/server.ts";

const EMAIL = "cross-machine@example.test";
const PORT = 39326;

if (Bun.argv.length !== 2) {
  console.error("Usage: bun scripts/acceptance/cross-machine-relay.ts");
  process.exit(2);
}

process.env.BETTER_AUTH_TELEMETRY = "false";
const dir = await mkdtemp(join(tmpdir(), "bosun-cross-machine-relay-"));
const otp = join(dir, "otp");
const origin = `http://127.0.0.1:${PORT}`;
const stop = Promise.withResolvers<void>();
const requestStop = () => stop.resolve();
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);

let relay: ReturnType<typeof startRelay> | undefined;
try {
  relay = startRelay({
    hostname: "127.0.0.1",
    port: PORT,
    dbPath: join(dir, "relay.db"),
    origin: origin.replace(/^http/, "ws"),
    accountAuth: {
      origin,
      secret: crypto.randomUUID() + crypto.randomUUID(),
      registration: "closed",
      async sendEmail(message) {
        if (message.email !== EMAIL) throw new Error("Use the synthetic acceptance address");
        await writeFile(otp, message.otp, { mode: 0o600 });
      },
    },
  });
  await relay.ready;
  console.log(`Relay: ${origin.replace(/^http/, "ws")}/ws`);
  console.log(`Sign-in address: ${EMAIL}`);
  console.log(`One-time code file: ${otp}`);
  await stop.promise;
} finally {
  try {
    await relay?.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
