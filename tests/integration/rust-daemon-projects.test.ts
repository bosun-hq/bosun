import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
} from "../../packages/client-core/src/index.ts";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { bosunPaths } from "../../apps/bosund/src/config.ts";
import { joinMachine } from "../../apps/bosund/src/join.ts";

// The web app's data source against the real Rust daemon, through a real relay.
// Build it first: cargo build --manifest-path crates/bosund/Cargo.toml
const BOSUND = process.env.BOSUND_BIN ?? join(import.meta.dir, "../../crates/bosund/target/debug/bosund");
const ORIGIN = "http://localhost:5173";
const EMAIL = "projects@example.test";

async function until<T>(label: string, read: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe.skipIf(!existsSync(BOSUND))("projects in the web app with the Rust daemon", () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-rust-projects-"));
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, webOrigins: [ORIGIN] });
  let session: WebLiveSession;
  let daemon: ReturnType<typeof Bun.spawn>;
  let machineId = "";

  beforeAll(async () => {
    await relay.ready;
    const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
    const cookies = new Map<string, string>();
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Origin", ORIGIN);
      if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
      const res = await fetch(input, { ...init, headers });
      for (const line of res.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
        if (name) cookies.set(name, value!);
      }
      return res;
    };
    const account = new WebAccountClient({ relayUrl, allowInsecureLoopback: true, fetchImpl });
    await account.sendEmailOtp(EMAIL);
    await account.verifyEmailOtp(EMAIL, auth.sent.get(EMAIL)!);
    const keyStore = new MemoryDeviceKeyStore();
    const enrolled = await account.completeFirstDeviceDirectly({
      recoverySync: new MemoryRecoverySyncStore(),
      loginIdentity: EMAIL,
      expectedAccountId: null,
      onDeviceReady: device => saveDeviceKeys(keyStore, device),
    });
    session = new WebLiveSession({
      relayUrl,
      accountId: enrolled.accountId,
      keyStore,
      localStore: new MemoryLocalStore(),
      allowInsecureLoopback: true,
      requireExistingKeys: true,
      fetchImpl,
      initialDeviceEntries: enrolled.list.entries,
    });
    await session.start();
    await session.waitForAuth(5_000);

    const env = {
      HOME: home,
      BOSUN_HOME: join(home, ".bosun"),
      CODEX_HOME: join(home, ".codex"),
      PATH: `${join(home, "bin")}:${process.env.PATH}`,
    };
    mkdirSync(join(home, "bin"));
    mkdirSync(env.CODEX_HOME);
    writeFileSync(join(env.CODEX_HOME, "auth.json"), "{}");
    symlinkSync(join(import.meta.dir, "rust-daemon.fixture.ts"), join(home, "bin/codex"));

    const invite = await session.inviteMachine();
    const joined = joinMachine({
      paths: bosunPaths(env.BOSUN_HOME),
      env,
      platform: "linux",
      wordsOnly: false,
      invite: invite.locator,
      relayOverride: invite.relayOrigin,
      confirm: async () => true,
      out: () => {},
      err: () => {},
    });
    const candidate = await (await invite.compare()).confirm(true);
    machineId = (await candidate!.confirm()).device;
    await joined;

    daemon = Bun.spawn([BOSUND, "daemon", "--relay", relayUrl], {
      env: { ...env, RUST_LOG: process.env.RUST_LOG ?? "warn" },
      stdout: "ignore",
      stderr: process.env.BOSUND_LOG ? Bun.file(process.env.BOSUND_LOG) : "ignore",
    });
    await until("the machine with a runtime", () => {
      void session.refreshMachines().catch(() => {});
      return session.machines().find(m => m.id === machineId && m.online && m.runtimes.some(r => r.id === "codex" && r.login === "logged_in"));
    });
  }, 40_000);

  afterAll(async () => {
    session?.close();
    daemon?.kill();
    await daemon?.exited;
    await relay.stop();
    rmSync(home, { recursive: true, force: true });
  });

  const text = (id: string) =>
    (session.thread(id)?.items ?? []).flatMap(i => (i.kind === "assistant" ? [i.md] : [])).join("\n");
  const base = () => ({ machineId, workspaceMode: "scratch", runtimeId: "codex", permissionMode: "approval_required" }) as const;

  test("talks in a project's main chat", async () => {
    expect(session.machines().find(m => m.id === machineId)?.supportsProjectChat).toBe(true);
    const chat = await session.createThread({ ...base(), role: "project", title: "接口性能", text: "" });
    await session.sendMessage(chat, "第一步做什么", []);
    await until("a reply in the main chat", () => text(chat).includes("第一步做什么"));
    expect(session.thread(chat)?.summary).toMatchObject({ role: "project", title: "接口性能" });
  }, 40_000);

  test("approves a command", async () => {
    const thread = await session.createThread({ ...base(), text: "需要审批" });
    const request = await until("the approval", () => session.attentionItems().find(a => a.threadId === thread));
    await session.approve(thread, request.itemId, "approve_once");
    await until("the command's result", () => text(thread).includes("命令已运行"));
    expect(session.attentionItems().filter(a => a.threadId === thread)).toEqual([]);
  }, 40_000);
});
