import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  accountKey,
  addEntry,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  keyActiveEntry,
  openCommand,
} from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { sessionCookie, testAccountAuth, webRequests } from "../../apps/account/src/access-fixture.ts";
import { startRelay } from "../../apps/account/src/server.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const EXAMPLE_BIN = resolve(REPO_ROOT, "apps/desktop/target/debug/examples/live_relay_smoke");

async function openMachineWs(wsUrl: string, account: string, device: ReturnType<typeof createDevice>) {
  const ws = new WebSocket(wsUrl);
  const inbox: Record<string, unknown>[] = [];
  ws.onmessage = ({ data }) => {
    inbox.push(JSON.parse(String(data)) as Record<string, unknown>);
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws open failed"));
  });
  const take = async (type: string): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const idx = inbox.findIndex(m => m.t === type);
      if (idx >= 0) return inbox.splice(idx, 1)[0]!;
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${type}`);
  };
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  send({ v: 0, t: "hello", mode: "device", account, device: device.device });
  const challenge = await take("challenge");
  send(relayAuthResponse(challenge, wsUrl, account, device.device, device.sign.seed, "device"));
  await take("welcome");
  return { send, take, close: () => ws.close() };
}

describe("Cross-Language Live Loopback E2E: Rust GPUI Desktop Core (bosun-client-core) <-> Bun Account Relay", () => {
  test("authenticates via Ed25519 challenge, syncs devs/grants, and delivers Rust-sealed signed command verified by TS", async () => {
    // Build the Rust smoke binary: try fast cached `--offline --locked` first, then online `--locked` on fresh CI runners.
    const cargoArgs = [
      "build",
      "--locked",
      "--manifest-path",
      "apps/desktop/Cargo.toml",
      "-p",
      "bosun-client-core",
      "--example",
      "live_relay_smoke",
    ];
    let build = Bun.spawnSync(["cargo", "--offline", ...cargoArgs], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0 && process.env.CARGO_NET_OFFLINE !== "true") {
      build = Bun.spawnSync(["cargo", ...cargoArgs], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
    }
    if (build.exitCode !== 0) {
      throw new Error(`cargo build live_relay_smoke failed:\n${build.stderr.toString()}`);
    }

    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });

    try {
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const request = webRequests(relay);

      // 1. Enroll account with Rust desktop client device + machine device
      const otpSend = await request("/api/auth/email-otp/send-verification-otp", {
        email: "desktop-gpui@example.test",
        type: "sign-in",
      });
      expect(otpSend.status).toBe(200);
      const signIn = await request("/api/auth/sign-in/email-otp", {
        email: "desktop-gpui@example.test",
        otp: auth.sent.get("desktop-gpui@example.test"),
      });
      expect(signIn.status).toBe(200);
      const cookie = sessionCookie(signIn);

      const { keys } = createAccount();
      const desktopDevice = createDevice("client");
      const machineDevice = createDevice("machine");

      const genesis = genesisEntry(keys, joinRequest(desktopDevice, keys.account), Date.now());
      const list = DeviceList.verify([genesis], { account: keys.account });

      const created = await request("/v0/accounts", genesis, { headers: { cookie } });
      expect(created.status).toBe(201);

      const addMachine = addEntry(list, deviceSigner(desktopDevice), joinRequest(machineDevice, keys.account), Date.now());
      list.append(addMachine);
      const acct = accountKey({ list, author: desktopDevice, at: Date.now() });
      list.append(acct.entry);

      const adminWs = await openMachineWs(wsUrl, keys.account, desktopDevice);
      for (const entry of [addMachine, acct.entry]) {
        adminWs.send(entry);
        await adminWs.take("dev_appended");
      }
      for (const grant of acct.grants) {
        adminWs.send(grant);
        await adminWs.take("granted");
      }
      const acctActive = keyActiveEntry(list, deviceSigner(desktopDevice), acct.material.key, Date.now());
      list.append(acctActive);
      adminWs.send(acctActive);
      await adminWs.take("dev_appended");
      adminWs.close();

      // 2. Connect target machine (bosund) to receive the Rust-signed command
      const machineWs = await openMachineWs(wsUrl, keys.account, machineDevice);

      // 3. Run the REAL Rust bosun-client-core RelayClient binary against the REAL Bun server!
      const proc = Bun.spawn(
        [
          EXAMPLE_BIN,
          wsUrl,
          keys.account,
          desktopDevice.device,
          b64u(desktopDevice.sign.seed),
          b64u(desktopDevice.box.secretKey),
          machineDevice.device,
          b64u(machineDevice.box.publicKey),
          "thr_rust_cross_lang_1",
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );

      const [exitCode, stdout, stderr, deliveredCmd] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        machineWs.take("cmd"),
      ]);

      if (exitCode !== 0) {
        throw new Error(`live_relay_smoke exited with ${exitCode}:\n${stderr}\n${stdout}`);
      }
      const report = JSON.parse(stdout.trim()) as Record<string, unknown>;
      expect(report).toMatchObject({
        ok: true,
        welcomeDevice: desktopDevice.device,
        commandId: "cmd_rust_live_e2e_001",
        verifiedDevEntries: 4,
        checkpointSeq: list.checkpoint().seq,
        checkpointHash: list.checkpoint().hash,
        sawGrants: true,
        sawQueued: true,
      });

      // 4. Verify & decrypt the Rust-sealed, Rust-Ed25519-signed CommandEnvelope (with Rust-verified checkpoint!) using TS @bosun/identity!
      const opened = openCommand(deliveredCmd, { list, me: machineDevice });
      expect(opened.envelope.from).toBe(desktopDevice.device);
      expect(opened.envelope.to).toBe(machineDevice.device);
      expect(opened.body).toMatchObject({
        op: "approve",
        thread: "thr_rust_cross_lang_1",
        item: "itm_rust_ap_1",
        request: "req_rust_e2e_1",
        decision: "approve_once",
        ckpt: list.checkpoint(),
      });

      machineWs.close();
    } finally {
      relay.stop();
    }
  }, 20_000);
});
