// Runs Bosun on this computer only: the relay, the web app and the Rust daemon. Everything it stores is in .dev/.
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BLOB_UPLOAD_PATH } from "../apps/api/src/blobs.ts";
import { startRelay } from "../apps/api/src/server.ts";

const repo = join(import.meta.dir, "..");
const data = join(repo, ".dev");
const relayPort = Number(process.env.BOSUN_DEV_RELAY_PORT ?? 8787);
const webPort = Number(process.env.BOSUN_DEV_WEB_PORT ?? 5173);
const relayOrigin = `http://127.0.0.1:${relayPort}`;
// The browser sends the sign-in cookie to the relay only when both use the same host name, so this is not localhost.
const webOrigin = `http://127.0.0.1:${webPort}`;
const daemonEnv = {
  ...process.env,
  BOSUN_HOME: join(data, "bosun"),
  BOSUN_LOCAL_SOCKET_DIR: join(data, "bosun", "sock"),
  // A locally built daemon has no Apple signature to check.
  BOSUN_ALLOW_UNSIGNED_LOCAL_PEER: "1",
};

for (const dir of [data, daemonEnv.BOSUN_HOME, daemonEnv.BOSUN_LOCAL_SOCKET_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });

if (!Bun.which("cargo")) {
  console.error("Rust is missing. Install it from https://rustup.rs, open a new terminal and run this command again.");
  process.exit(1);
}
console.log("Building the daemon. The first build takes a few minutes.");
const manifest = join(repo, "crates", "bosund", "Cargo.toml");
const build = Bun.spawnSync(["cargo", "build", "--locked", "--manifest-path", manifest, "--bin", "bosund"], {
  cwd: dirname(manifest), stdout: "inherit", stderr: "inherit",
});
if (!build.success) process.exit(1);

// `bosun` runs the daemon built above with its data in .dev/, so an installed Bosun is left alone.
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const bosun = join(data, "bin", "bosun");
const settings = ["BOSUN_HOME", "BOSUN_LOCAL_SOCKET_DIR", "BOSUN_ALLOW_UNSIGNED_LOCAL_PEER"] as const;
mkdirSync(dirname(bosun), { recursive: true });
writeFileSync(bosun, `#!/bin/sh
${settings.map(name => `export ${name}=${quote(daemonEnv[name])}`).join("\n")}
exec ${quote(join(dirname(manifest), "target", "debug", "bosund"))} "$@"
`);
chmodSync(bosun, 0o755);

const secretFile = join(data, "auth-secret");
if (!existsSync(secretFile)) writeFileSync(secretFile, crypto.randomUUID() + crypto.randomUUID(), { mode: 0o600 });

// Encrypted attachments are files in .dev/blobs instead of objects in S3. The names are hashes, so no key can leave the folder.
const blobs = join(data, "blobs");
mkdirSync(blobs, { recursive: true, mode: 0o700 });
const blobName = (key: string) => new Bun.CryptoHasher("sha256").update(key).digest("hex");
const blobServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    const file = Bun.file(join(blobs, name));
    if (request.method !== "GET" || !/^[0-9a-f]{64}$/.test(name) || !await file.exists()) return new Response(null, { status: 404 });
    return new Response(file, { headers: { "Access-Control-Allow-Origin": webOrigin } });
  },
});

const relay = startRelay({
  hostname: "127.0.0.1",
  port: relayPort,
  dbPath: join(data, "relay.sqlite"),
  origin: relayOrigin.replace("http", "ws"),
  blobs: {
    uploadUrl: relayOrigin + BLOB_UPLOAD_PATH,
    allowInsecureUploadUrl: true,
    objects: {
      async put(key, bytes) { await Bun.write(join(blobs, blobName(key)), bytes); },
      async copy(source, destination) { await Bun.write(join(blobs, blobName(destination)), Bun.file(join(blobs, blobName(source)))); },
      async delete(key) { rmSync(join(blobs, blobName(key)), { force: true }); },
      download: key => `http://127.0.0.1:${blobServer.port}/${blobName(key)}`,
    },
  },
  accountAuth: {
    origin: relayOrigin,
    secret: readFileSync(secretFile, "utf8"),
    registration: "open",
    webOrigins: [webOrigin],
    async sendEmail({ email, otp }) {
      console.log(`\n  Sign-in code for ${email}: ${otp}\n`);
    },
  },
});
await relay.ready;

const web = Bun.spawn(["bun", "run", "dev", "--port", String(webPort), "--strictPort"], {
  cwd: join(repo, "apps", "web"),
  env: { ...process.env, VITE_BOSUN_API_ORIGIN: relayOrigin },
  stdout: "ignore",
  stderr: "inherit",
});
const log = openSync(join(data, "daemon.log"), "a");
const daemon = Bun.spawn([bosun, "daemon"], { env: daemonEnv, stdout: log, stderr: log });

console.log(`
Bosun is running on this computer.

  1. Open ${webOrigin} and sign in with any email address. The code appears here.
  2. In a second terminal, in this folder, run:
       export PATH="$PWD/.dev/bin:$PATH"
       bosun project add <path to a repository>
  3. In the web app, add a machine and run the command it shows in that second terminal.

Data and logs are in .dev/. Press Ctrl+C to stop.
`);

let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  web.kill();
  daemon.kill();
  await Promise.all([web.exited, daemon.exited]);
  await relay.stop();
  await blobServer.stop(true);
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
void web.exited.then(code => { if (!stopping) { console.error(`The web app stopped (${code}).`); void stop(1); } });
void daemon.exited.then(code => { if (!stopping) { console.error(`The daemon stopped (${code}). See .dev/daemon.log.`); void stop(1); } });
