// Run the selected release source in both native NSH hosts against disposable account state.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const source = resolve(process.argv[2] ?? ".");
const client = join(source, "apps/client");
const templates = resolve(import.meta.dir, "../apps/client/testing/release-enrollment");
const relayModule: typeof import("../apps/account/src/server") =
  await import(pathToFileURL(join(source, "apps/account/src/server.ts")).href);

const selected = process.argv.slice(3);
const targets = selected.length ? selected : ["macos", "ios"];
if (targets.some(target => target !== "macos" && target !== "ios") || process.platform !== "darwin") {
  throw new Error("Run on macOS with only macos and/or ios targets");
}
if (!process.env.CARGO_TARGET_DIR) throw new Error("Set CARGO_TARGET_DIR to a task-owned directory");

function simctl(...args: string[]): string {
  const result = Bun.spawnSync(["xcrun", "simctl", ...args], { stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`simctl ${args[0]} failed`);
  return result.stdout.toString().trim();
}

function createSimulator() {
  const { runtimes } = JSON.parse(simctl("list", "runtimes", "-j")) as {
    runtimes: {
      identifier: string; platform: string; isAvailable: boolean;
      supportedDeviceTypes?: { identifier: string; name: string }[];
    }[];
  };
  for (const runtime of runtimes.toReversed()) {
    const type = runtime.supportedDeviceTypes?.find(item => item.name.startsWith("iPhone"));
    if (runtime.platform === "iOS" && runtime.isAvailable && type) {
      return simctl("create", "Bosun release enrollment", type.identifier, runtime.identifier);
    }
  }
  throw new Error("An available iOS Simulator runtime with an iPhone device type is required");
}

const settings = join(client, ".nsh");
await mkdir(settings, { recursive: true });
const fixture = await mkdtemp(join(settings, "release-enrollment-"));
const mail = new Map<string, string>();
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = probe.port!;
const origin = probe.url.origin;
await probe.stop(true);
const relay = relayModule.startRelay({
  hostname: "127.0.0.1", port, dbPath: ":memory:",
  accountAuth: { origin, secret: crypto.randomUUID() + crypto.randomUUID(), rateLimit: false, registration: "open",
    async sendEmail({ email, otp }) { mail.set(email, otp); } },
});
const cookieProbe = "/cookie-probe/" + crypto.randomUUID();
const probeCookies = (request: Request) => {
  const names = (request.headers.get("cookie") ?? "").split(";").map(cookie => cookie.trim().split("=")[0]);
  return {
    ambient: names.includes("fixture_ambient"),
    response: names.includes("fixture_response"),
    explicit: names.includes("fixture_explicit"),
  };
};
const control = Bun.serve({
  hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === cookieProbe + "/seed") {
      return new Response(null, { status: 204, headers: {
        "set-cookie": `fixture_ambient=seeded; Path=${cookieProbe}; HttpOnly; Max-Age=600`,
      } });
    }
    if (url.pathname === cookieProbe + "/observe") return Response.json(probeCookies(request));
    if (url.pathname === cookieProbe + "/account") {
      const headers = new Headers();
      for (const name of ["fixture_other", "fixture_response"]) {
        headers.append("Set-Cookie", `${name}=local; Path=${cookieProbe}; HttpOnly; Max-Age=600`);
      }
      return Response.json(probeCookies(request), { headers });
    }
    if (url.pathname !== "/otp" || request.method !== "GET") return new Response(null, { status: 404 });
    const email = url.searchParams.get("email") ?? "";
    const otp = mail.get(email);
    mail.delete(email);
    return otp ? new Response(otp, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
  },
});

let device: string | undefined;
try {
  await Promise.all(["App.tsx", "Scenario.ts"].map(name => copyFile(join(templates, name), join(fixture, name))));
  await writeFile(join(fixture, "nsh.json"), JSON.stringify({
    name: "Bosun Release Enrollment", id: "dev.bosun.qa.release-enrollment", version: "0.1.0",
    rust: ["../../ext/secure-store"], features: ["websocket"], capabilities: { network: { hosts: ["127.0.0.1"] } },
  }));
  for (const target of targets) {
    if (target === "ios") {
      device = createSimulator();
      simctl("boot", device);
      simctl("bootstatus", device, "-b");
    }
    const args = [origin.replace(/^http/, "ws") + "/ws", control.url.origin, crypto.randomUUID() + "@example.test", control.url.origin + cookieProbe];
    await writeFile(join(fixture, "Enrollment.test.tsx"),
      `import { enrollmentScenario } from "./Scenario";\nenrollmentScenario(...${JSON.stringify(args)});\n`);
    const status = await Bun.spawn(["nsh", "test", "Enrollment.test.tsx", "--target", target,
      ...(device ? ["--device", device] : [])], { cwd: fixture, stdout: "inherit", stderr: "inherit" }).exited;
    if (status !== 0) throw new Error(`${target} enrollment regression failed`);
  }
} finally {
  try {
    if (device) {
      Bun.spawnSync(["xcrun", "simctl", "shutdown", device]);
      simctl("delete", device);
    }
  } finally {
    await control.stop(true);
    await relay.stop();
    await rm(fixture, { recursive: true, force: true });
  }
}
