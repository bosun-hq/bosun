import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  accountKey,
  addEntry,
  buildDiscovery,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  keyActiveEntry,
  openCommand,
  threadKey,
  type JoinRequest,
} from "@bosun/identity";
import {
  b64u,
  buildFrame,
  buildRecord,
  genesisHash,
  relayAuthResponse,
  type RecordBody,
} from "@bosun/protocol";
import {
  DesktopBridgeDataSource,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  prepareAccountLocalStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
  type FetchLike,
} from "../../packages/client-core/src/index.ts";
import { sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PROBE_BIN = resolve(REPO_ROOT, "apps/desktop/target/debug/examples/desktop_sync_probe");
const WEB_DIST_DIR = resolve(REPO_ROOT, "apps/web/dist");

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 35));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ""}`);
}

async function openDeviceWs(wsUrl: string, account: string, device: ReturnType<typeof createDevice>) {
  const ws = new WebSocket(wsUrl);
  const inbox: Record<string, unknown>[] = [];
  ws.onmessage = ({ data }) => {
    inbox.push(JSON.parse(String(data)) as Record<string, unknown>);
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws open failed"));
  });
  const take = async (type: string, timeoutMs = 5_000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = inbox.findIndex(m => m.t === type);
      if (idx >= 0) return inbox.splice(idx, 1)[0]!;
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${type}; inbox=${JSON.stringify(inbox.map(m => m.t))}`);
  };
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  send({ v: 0, t: "hello", mode: "device", account, device: device.device });
  const challenge = await take("challenge");
  send(relayAuthResponse(challenge, wsUrl, account, device.device, device.sign.seed, "device"));
  await take("welcome");
  return { send, take, close: () => ws.close() };
}

/**
 * Transparent WebSocket wire-tap proxy forwarding 1:1 to the real `apps/api` relay so tests
 * can assert exact wire cursors sent by independent OS processes (incremental resume proof)
 * and inject a deterministic mid-pagination socket drop.
 */
function startWsWireTap(targetWsUrl: string) {
  const sentByClient: Record<string, unknown>[] = [];
  const sentByServer: Record<string, unknown>[] = [];
  let dropOnNextGrantsEnd = false;
  let droppedOnce = false;

  const server = Bun.serve<{ upstream?: WebSocket; pending: string[] }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: { pending: [] } })) return;
      return new Response("ws only", { status: 400 });
    },
    websocket: {
      open(ws) {
        const upstream = new WebSocket(targetWsUrl);
        ws.data.upstream = upstream;
        upstream.onopen = () => {
          for (const raw of ws.data.pending.splice(0)) {
            upstream.send(raw);
          }
        };
        upstream.onmessage = ({ data }) => {
          const text = String(data);
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            sentByServer.push(parsed);
            if (dropOnNextGrantsEnd && !droppedOnce && parsed.t === "grants_end" && parsed.more === true) {
              droppedOnce = true;
              dropOnNextGrantsEnd = false;
              ws.send(text);
              ws.close(1011, "mid_pagination_drop");
              upstream.close();
              return;
            }
          } catch {
            // ignore non-JSON
          }
          if (ws.readyState === 1) ws.send(text);
        };
        upstream.onclose = () => {
          if (ws.readyState === 1) ws.close();
        };
      },
      message(ws, message) {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        try {
          sentByClient.push(JSON.parse(text) as Record<string, unknown>);
        } catch {
          // ignore
        }
        const upstream = ws.data.upstream;
        if (upstream && upstream.readyState === WebSocket.OPEN) {
          upstream.send(text);
        } else {
          ws.data.pending.push(text);
        }
      },
      close(ws) {
        ws.data.upstream?.close();
      },
    },
  });

  return {
    wsUrl: `ws://127.0.0.1:${server.port}/ws`,
    sentByClient,
    sentByServer,
    armMidPaginationDrop() {
      dropOnNextGrantsEnd = true;
      droppedOnce = false;
    },
    clearLogs() {
      sentByClient.length = 0;
      sentByServer.length = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}

interface ProbeHandle {
  ready: {
    deviceId: string;
    joinRequest: JoinRequest | null;
    webHostUrl: string;
    webBootstrapUrl: string;
    shouldAutoConnect: boolean;
    offlineMachineCount: number;
    offlineThreadCount: number;
  };
  token: string;
  getState: () => Promise<Record<string, any>>;
  postAction: (action: Record<string, unknown>) => Promise<Record<string, any>>;
  sendCmd: (cmd: Record<string, unknown>) => Promise<Record<string, any>>;
  quit: () => Promise<number>;
}

async function spawnDesktopProbe(args: string[]): Promise<ProbeHandle> {
  const proc = Bun.spawn([PROBE_BIN, ...args], {
    cwd: REPO_ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const readLine = async (): Promise<string> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) return line;
      }
      const { value, done } = await reader.read();
      if (done) {
        const stderr = await new Response(proc.stderr).text();
        throw new Error(`desktop_sync_probe exited prematurely:\n${stderr}`);
      }
      buf += decoder.decode(value, { stream: true });
    }
    throw new Error("Timed out reading line from desktop_sync_probe");
  };

  const readyLine = await readLine();
  const ready = JSON.parse(readyLine) as ProbeHandle["ready"];

  // The bare origin must not hand the bridge token to an arbitrary local process...
  const bareResp = await fetch(`${ready.webHostUrl}/`);
  expect(bareResp.status).toBe(403);
  expect(await bareResp.text()).not.toContain("__BOSUN_DESKTOP_BRIDGE__");

  // ...only the single-use link the host mints for its own WebView does (exact same path as WKWebView!).
  const htmlResp = await fetch(ready.webBootstrapUrl);
  expect(htmlResp.status).toBe(200);
  expect(htmlResp.headers.get("set-cookie") ?? "").toContain("HttpOnly");
  const html = await htmlResp.text();
  expect((await fetch(ready.webBootstrapUrl)).status).toBe(403);
  const match = /window\.__BOSUN_DESKTOP_BRIDGE__\s*=\s*(?:Object\.freeze\()?(\{[^)]+\})\)?;/.exec(html);
  if (!match?.[1]) {
    throw new Error(`Could not find injected __BOSUN_DESKTOP_BRIDGE__ in DesktopWebHost index.html`);
  }
  const bridgeObj = JSON.parse(match[1]) as { token: string; baseUrl: string };
  const token = bridgeObj.token;

  const getState = async () => {
    const res = await fetch(`${ready.webHostUrl}/api/desktop/state`, {
      headers: {
        Origin: ready.webHostUrl,
        "X-Bosun-Desktop-Token": token,
      },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, any>;
  };

  const postAction = async (action: Record<string, unknown>) => {
    const res = await fetch(`${ready.webHostUrl}/api/desktop/action`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ready.webHostUrl,
        "X-Bosun-Desktop-Token": token,
      },
      body: JSON.stringify(action),
    });
    const payload = (await res.json()) as Record<string, any>;
    if (!res.ok) {
      throw new Error(`DesktopWebHost action ${action.kind} failed (${res.status}): ${JSON.stringify(payload)}`);
    }
    return payload;
  };

  const sendCmd = async (cmd: Record<string, unknown>) => {
    proc.stdin.write(`${JSON.stringify(cmd)}\n`);
    proc.stdin.flush();
    return JSON.parse(await readLine()) as Record<string, any>;
  };

  const quit = async () => {
    try {
      await sendCmd({ cmd: "quit" });
    } catch {
      proc.kill();
    }
    return await proc.exited;
  };

  return { ready, token, getState, postAction, sendCmd, quit };
}

describe("Cross-Language Real Relay E2E: Multi-Page Sync, Live Streaming, Bidirectional Meta, and Independent-Process Cold Restart", () => {
  test("verifies all three Bosun sync capabilities across REAL apps/account relay, Rust Desktop processes, DesktopWebHost, and Mobile WebLiveSession", async () => {
    // Ensure the shared Web UI bundle (`apps/web/dist/index.html`) exists on fresh checkouts/CI.
    if (!existsSync(join(WEB_DIST_DIR, "index.html"))) {
      const webBuild = Bun.spawnSync(["bun", "run", "--cwd", "apps/web", "build"], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (webBuild.exitCode !== 0) {
        throw new Error(
          `bun run --cwd apps/web build failed:\n${webBuild.stdout.toString()}\n${webBuild.stderr.toString()}`,
        );
      }
    }

    // Build the headless Rust desktop probe binary (exercises exact main.rs init_desktop_engine +
    // DesktopWebHost path without requiring Linux X11/Wayland GUI libraries on fresh Ubuntu CI).
    const cargoArgs = [
      "build",
      "--locked",
      "--no-default-features",
      "--manifest-path",
      "apps/desktop/Cargo.toml",
      "-p",
      "bosun-desktop",
      "--example",
      "desktop_sync_probe",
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
      throw new Error(`cargo build desktop_sync_probe failed:\n${build.stderr.toString()}`);
    }

    const workDir = mkdtempSync(join(tmpdir(), "bosun-cold-restart-e2e-"));
    const dataDir = join(workDir, "desktop-profile");
    const credKeyFile = join(workDir, "cred.key");
    const credKeyBytes = crypto.getRandomValues(new Uint8Array(32));
    writeFileSync(credKeyFile, credKeyBytes, { mode: 0o600 });
    chmodSync(credKeyFile, 0o600);

    // Start REAL isolated apps/account relay with pageSize=2 to force genuine multi-page pagination!
    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, pageSize: 2 });
    const relayWsUrl = `ws://127.0.0.1:${relay.port}/ws`;
    const wireTap = startWsWireTap(relayWsUrl);

    let proc1: ProbeHandle | null = null;
    let proc2: ProbeHandle | null = null;
    let mobileSession: WebLiveSession | null = null;
    let machine4Ws: Awaited<ReturnType<typeof openDeviceWs>> | null = null;

    try {
      const request = webRequests(relay);
      const otpSend = await request("/api/auth/email-otp/send-verification-otp", {
        email: "sync-e2e@example.test",
        type: "sign-in",
      });
      expect(otpSend.status).toBe(200);
      const signIn = await request("/api/auth/sign-in/email-otp", {
        email: "sync-e2e@example.test",
        otp: auth.sent.get("sync-e2e@example.test"),
      });
      expect(signIn.status).toBe(200);
      const cookie = sessionCookie(signIn);

      // 1. Create account + mobile client + 4 sorted machines (so m4 is strictly on the LAST discs_end page!).
      const { keys } = createAccount();
      const mobileDevice = createDevice("client");
      const extraClient = createDevice("client");
      const machines = [
        createDevice("machine"),
        createDevice("machine"),
        createDevice("machine"),
        createDevice("machine"),
      ].sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
      const [m1, m2, m3, m4] = machines as [
        ReturnType<typeof createDevice>,
        ReturnType<typeof createDevice>,
        ReturnType<typeof createDevice>,
        ReturnType<typeof createDevice>,
      ];

      // Launch Rust Desktop Process #1 OFFLINE first so it generates its real device keypair inside
      // EncryptedFileCredentialStore + binds SQLCipher to `keys.account` (ZERO plaintext keys on disk!).
      proc1 = await spawnDesktopProbe([
        "--live",
        "--offline",
        "--data-dir",
        dataDir,
        "--credential-key-file",
        credKeyFile,
        "--account",
        keys.account,
        "--email",
        "sync-e2e@example.test",
        "--relay",
        wireTap.wsUrl,
        "--web-dist",
        WEB_DIST_DIR,
      ]);
      expect(proc1.ready.deviceId.startsWith("dev_")).toBe(true);
      expect(proc1.ready.joinRequest).toBeTruthy();

      // Enroll account with 8+ dev entries (4+ pages at pageSize=2!)
      const genesis = genesisEntry(keys, joinRequest(mobileDevice, keys.account), Date.now());
      const list = DeviceList.verify([genesis], { account: keys.account });
      const created = await request("/v0/accounts", genesis, { headers: { cookie } });
      expect(created.status).toBe(201);

      const addDesktop = addEntry(list, deviceSigner(mobileDevice), proc1.ready.joinRequest!, Date.now());
      list.append(addDesktop);
      const addM1 = addEntry(list, deviceSigner(mobileDevice), joinRequest(m1, keys.account), Date.now());
      list.append(addM1);
      const addM2 = addEntry(list, deviceSigner(mobileDevice), joinRequest(m2, keys.account), Date.now());
      list.append(addM2);
      const addM3 = addEntry(list, deviceSigner(mobileDevice), joinRequest(m3, keys.account), Date.now());
      list.append(addM3);
      const addM4 = addEntry(list, deviceSigner(mobileDevice), joinRequest(m4, keys.account), Date.now());
      list.append(addM4);

      const acct = accountKey({ list, author: mobileDevice, at: Date.now() });
      list.append(acct.entry);

      const adminWs = await openDeviceWs(relayWsUrl, keys.account, mobileDevice);
      for (const entry of [addDesktop, addM1, addM2, addM3, addM4, acct.entry]) {
        adminWs.send(entry);
        await adminWs.take("dev_appended");
      }
      for (const grant of acct.grants) {
        adminWs.send(grant);
        await adminWs.take("granted");
      }
      const acctActive = keyActiveEntry(list, deviceSigner(mobileDevice), acct.material.key, Date.now());
      list.append(acctActive);
      adminWs.send(acctActive);
      await adminWs.take("dev_appended");
      const prevDevHeadSeq = list.head!.seq;
      expect(prevDevHeadSeq).toBe(8);

      // Publish 4 encrypted discoveries (2+ pages at pageSize=2), with m4 on the LAST page + permission cap!
      const machineNames = ["Alpha Mac", "Beta Linux", "Gamma Box", "Delta M4 Last-Page"];
      for (let i = 0; i < machines.length; i++) {
        const m = machines[i]!;
        const mWs = await openDeviceWs(relayWsUrl, keys.account, m);
        const disc = buildDiscovery({
          account: keys.account,
          author: m,
          seq: 1,
          accountKey: acct.material,
          inventory: {
            name: machineNames[i]!,
            at: Date.now(),
            runtimes: [
              { id: "claude", version: "2.1.48", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
              { id: "codex", version: "0.104.0", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
            ],
            projects: [{ id: `prj_m${i + 1}`, name: `repo-m${i + 1}`, dirty: false }],
            ...(i === 3
              ? { permissionCaps: { claude: { cap: "auto_edit", modes: ["read_only", "approval_required", "auto_edit"] } } }
              : {}),
          } as any,
        });
        mWs.send(disc);
        await mWs.take("disc_stored");
        if (i === 3) {
          machine4Ws = mWs;
        } else {
          mWs.close();
        }
      }

      // Create 3 threads across m1, m2, and m4 so grants_end spans MULTIPLE pages (pageSize=2),
      // with our primary target thread on LAST-PAGE machine m4 on the LAST grant page!
      const tk1 = threadKey({ list, writer: m1 });
      const tk2 = threadKey({ list, writer: m2 });
      const tk4 = threadKey({ list, writer: m4 });
      const m1Ws = await openDeviceWs(relayWsUrl, keys.account, m1);
      for (const g of tk1.grants) {
        m1Ws.send(g);
        await m1Ws.take("granted");
      }
      m1Ws.close();
      const m2Ws = await openDeviceWs(relayWsUrl, keys.account, m2);
      for (const g of tk2.grants) {
        m2Ws.send(g);
        await m2Ws.take("granted");
      }
      m2Ws.close();
      for (const g of tk4.grants) {
        machine4Ws!.send(g);
        await machine4Ws!.take("granted");
      }

      const targetThreadId = tk4.thread.thread;
      const targetKey = { id: tk4.key.key, key: tk4.key.secret };

      // Helper to append real hash-chained encrypted records on m4
      let recSeq = 0;
      let prevHash: Uint8Array = genesisHash();
      const publishRec = async (body: RecordBody) => {
        recSeq += 1;
        const built = buildRecord({
          thread: targetThreadId,
          epoch: 0,
          seq: recSeq,
          prev: prevHash,
          threadKey: targetKey,
          writer: { deviceId: m4.device, signingSeed: m4.sign.seed },
          body,
        });
        prevHash = built.hash;
        machine4Ws!.send(built.envelope);
        await machine4Ws!.take("appended");
        return built;
      };

      await publishRec({
        item: "itm_thr_m4",
        kind: "thread",
        ts: Date.now(),
        status: "completed",
        data: {
          title: "Last-Page M4 Sync Thread",
          runtime: "claude",
          mode: "auto_edit",
          model: "claude-sonnet-4-6",
          project: { id: "prj_m4", name: "repo-m4" },
        },
      });
      await publishRec({
        item: "itm_u1",
        kind: "user_message",
        ts: Date.now(),
        status: "completed",
        data: { text: "Stream an answer and verify sync." },
      });
      await publishRec({
        item: "itm_a1",
        kind: "assistant_message",
        run: "run_1",
        ts: Date.now(),
        status: "running",
        data: { text: "" },
      });

      // 2. Start Mobile WebLiveSession AND connect Rust Desktop Process #1 (arming a mid-pagination drop!)
      const mobileKeys = new MemoryDeviceKeyStore();
      await saveDeviceKeys(mobileKeys, mobileDevice);
      const sentToMobile: Record<string, unknown>[] = [];
      mobileSession = new WebLiveSession({
        relayUrl: relayWsUrl,
        accountId: keys.account,
        keyStore: mobileKeys,
        localStore: new MemoryLocalStore(),
        allowInsecureLoopback: true,
        openSocket: url => {
          const socket = new WebSocket(url);
          socket.addEventListener("message", ({ data }) => sentToMobile.push(JSON.parse(String(data))));
          return socket;
        },
      });
      await mobileSession.start();

      // Arm mid-pagination drop on the proxy so Rust Desktop Process #1 experiences a real disconnect
      // mid-grants pagination and must reconnect without missing the last-page machine or grant!
      wireTap.armMidPaginationDrop();
      const connRes = await proc1.sendCmd({ cmd: "connect", relayUrl: wireTap.wsUrl });
      expect(connRes.ok).toBe(true);

      // Verify BOTH Desktop (via DesktopWebHost) AND Mobile see ALL 4 machines (incl. last-page Delta M4) & target thread!
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const mList = snap.state.machines as any[];
        const detail = snap.threadDetails[targetThreadId];
        return mList.length === 4 &&
            mList.some((m: any) => m.id === m4.device && m.name === "Delta M4 Last-Page") &&
            detail?.summary?.title === "Last-Page M4 Sync Thread"
          ? snap
          : null;
      }, 12_000);
      await waitFor(() => {
        const mList = mobileSession!.machines();
        const snap = mobileSession!.thread(targetThreadId);
        return mList.length === 4 &&
            mList.some(m => m.id === m4.device && m.name === "Delta M4 Last-Page") &&
            snap?.summary.title === "Last-Page M4 Sync Thread"
          ? snap
          : null;
      }, 10_000);

      // A `running` assistant_message placeholder MUST NOT mark the thread unread on either Desktop or Mobile!
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const dHasRunning = (snap.threadDetails[targetThreadId]?.timeline as any[])?.some(
          it => it.id === "itm_a1" && it.streaming === true,
        );
        const mHasRunning = mobileSession!.thread(targetThreadId)?.items.some(
          it => it.kind === "assistant" && it.id === "itm_a1" && it.streaming,
        );
        return dHasRunning && mHasRunning ? snap : null;
      });
      expect((await proc1.getState()).state.threads.find((t: any) => t.id === targetThreadId)?.unreadCount).toBe(0);
      expect(mobileSession.thread(targetThreadId)?.summary.unread).toBe(0);

      // Verify multi-page cursors actually happened on the real apps/account relay!
      expect(wireTap.sentByServer.filter(m => m.t === "devs_end" && m.more === true).length).toBeGreaterThanOrEqual(2);
      expect(wireTap.sentByServer.filter(m => m.t === "grants_end" && m.more === true).length).toBeGreaterThanOrEqual(1);
      expect(wireTap.sentByServer.filter(m => m.t === "discs_end" && m.more === true).length).toBeGreaterThanOrEqual(1);

      // Frames are ephemeral: the relay never sends them to a subscriber that is still catching up, and a synced
      // timeline alone does not prove catch-up is over. `meta_live` marks the point from which frames are forwarded.
      const isLive = (sent: Record<string, unknown>[]) =>
        sent.some(m => m.t === "meta_live" && m.thread === targetThreadId);
      await waitFor(() => isLive(wireTap.sentByServer) && isLive(sentToMobile));

      // 3. LIVE STREAMING (`frm`): out-of-order idx + replay duplicate + reasoning -> clean final `rec` handoff!
      const now = Date.now();
      const bootId = b64u(crypto.getRandomValues(new Uint8Array(16)));
      const sendFrame = (n: number, item: string, part: "text" | "reasoning", idx: number, text: string) => {
        const env = buildFrame({
          thread: targetThreadId,
          key: targetKey,
          author: { deviceId: m4.device, signingSeed: m4.sign.seed },
          body: { fctr: { boot: bootId, n }, at: now, kind: "delta", item, part, idx, text },
        });
        machine4Ws!.send(env);
      };
      sendFrame(1, "itm_a1", "text", 2, " world!");
      sendFrame(1, "itm_a1", "text", 9, " REPLAY_MUST_DROP"); // exact replay n=1
      sendFrame(2, "itm_a1", "text", 0, "Hello");
      sendFrame(3, "itm_a1", "text", 1, " streaming");
      sendFrame(4, "itm_r1", "reasoning", 0, "Analyzing relay wire bytes...");

      // Both Desktop & Mobile display ordered streamed text & reasoning live!
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const tl = snap.threadDetails[targetThreadId]?.timeline as any[] | undefined;
        const a1 = tl?.find(it => it.kind === "assistant_message" && it.id === "itm_a1");
        const r1 = tl?.find(it => it.kind === "reasoning" && it.id === "itm_r1");
        return a1?.markdown === "Hello streaming world!" && a1?.streaming === true && r1?.text === "Analyzing relay wire bytes..."
          ? snap
          : null;
      });
      await waitFor(() => {
        const tl = mobileSession!.thread(targetThreadId)?.items;
        const a1 = tl?.find(it => it.kind === "assistant" && it.id === "itm_a1");
        const r1 = tl?.find(it => it.kind === "reasoning" && it.id === "itm_r1");
        return a1?.kind === "assistant" && a1.md === "Hello streaming world!" && a1.streaming &&
            r1?.kind === "reasoning" && r1.text === "Analyzing relay wire bytes..."
          ? tl
          : null;
      });

      // Publish authoritative final record + late stale frame -> zero duplicate text, zero leftover spinner!
      await publishRec({
        item: "itm_a1",
        kind: "assistant_message",
        run: "run_1",
        ts: Date.now(),
        status: "completed",
        data: { text: "Hello streaming world! Final verified." },
      });
      sendFrame(5, "itm_a1", "text", 3, " LATE_AFTER_FINAL");

      await waitFor(async () => {
        const snap = await proc1!.getState();
        const tl = snap.threadDetails[targetThreadId]?.timeline as any[] | undefined;
        const a1s = tl?.filter(it => it.kind === "assistant_message" && it.id === "itm_a1") ?? [];
        return a1s.length === 1 &&
            a1s[0].markdown === "Hello streaming world! Final verified." &&
            a1s[0].streaming === false
          ? snap
          : null;
      });
      await waitFor(() => {
        const tl = mobileSession!.thread(targetThreadId)?.items ?? [];
        const a1s = tl.filter(it => it.kind === "assistant" && it.id === "itm_a1");
        return a1s.length === 1 &&
            a1s[0]?.kind === "assistant" &&
            a1s[0].md === "Hello streaming world! Final verified." &&
            a1s[0].streaming === false
          ? a1s
          : null;
      });

      // Interrupted turn: stream partial text then emit interrupted record
      await publishRec({
        item: "itm_a2",
        kind: "assistant_message",
        run: "run_2",
        ts: Date.now(),
        status: "running",
        data: { text: "" },
      });
      sendFrame(6, "itm_a2", "text", 0, "Partial cut off");
      await waitFor(() => {
        const a2 = mobileSession!.thread(targetThreadId)?.items.find(it => it.kind === "assistant" && it.id === "itm_a2");
        return a2?.kind === "assistant" && a2.md === "Partial cut off" && a2.streaming ? a2 : null;
      });
      await publishRec({
        item: "itm_a2",
        kind: "assistant_message",
        run: "run_2",
        ts: Date.now(),
        status: "interrupted",
        data: { text: "" },
      });
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const a2 = (snap.threadDetails[targetThreadId]?.timeline as any[])?.find(it => it.id === "itm_a2");
        return a2?.streaming === false && a2?.interrupted === true ? a2 : null;
      });
      await waitFor(() => {
        const a2 = mobileSession!.thread(targetThreadId)?.items.find(it => it.id === "itm_a2");
        return a2?.kind === "assistant" && !a2.streaming && a2.interrupted ? a2 : null;
      });

      // 4. BIDIRECTIONAL META SYNC (`readUpTo`, `pinned`, `archived`) Desktop <-> Mobile over REAL apps/account!
      // 4a. Assert BOTH Desktop & Mobile show unread > 0 BEFORE marking read!
      const preReadDesktop = await proc1.getState();
      const preReadDesktopSum = (preReadDesktop.state.threads as any[]).find(t => t.id === targetThreadId);
      expect(preReadDesktopSum?.unreadCount).toBeGreaterThan(0);
      expect(mobileSession.thread(targetThreadId)?.summary.unread).toBeGreaterThan(0);

      // 4b. Desktop -> Mobile: Pin & Mark Read via DesktopWebHost POST /api/desktop/action
      await proc1.postAction({ kind: "setThreadPinned", threadId: targetThreadId, pinned: true });
      await proc1.postAction({ kind: "markThreadRead", threadId: targetThreadId });

      await waitFor(async () => {
        const snap = await proc1!.getState();
        const sum = (snap.state.threads as any[]).find(t => t.id === targetThreadId);
        return sum?.pinned === true && sum?.unreadCount === 0 ? sum : null;
      });
      await waitFor(() => {
        const sum = mobileSession!.thread(targetThreadId)?.summary;
        return sum?.pinned === true && sum?.unread === 0 ? sum : null;
      });

      // 4c. Mobile -> Desktop READ SYNC: publish a NEW incoming message, assert BOTH sides show unread > 0
      //     BEFORE Mobile marks it read, then Mobile marks read and Desktop clears unreadCount to 0!
      await publishRec({
        item: "itm_incoming_for_mobile_read",
        kind: "assistant_message",
        ts: Date.now(),
        status: "completed",
        data: { text: "New incoming reply to verify mobile-to-desktop read sync." },
      });
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const sum = (snap.state.threads as any[]).find(t => t.id === targetThreadId);
        return sum?.unreadCount > 0 ? sum : null;
      });
      await waitFor(() => {
        const sum = mobileSession!.thread(targetThreadId)?.summary;
        return sum && sum.unread > 0 ? sum : null;
      });
      await mobileSession.markThreadRead(targetThreadId);
      expect(mobileSession.thread(targetThreadId)?.summary.unread).toBe(0);
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const sum = (snap.state.threads as any[]).find(t => t.id === targetThreadId);
        return sum?.unreadCount === 0 ? sum : null;
      });

      // 4d. Mobile -> Desktop: Archive & Unpin via Mobile WebLiveSession
      await mobileSession.setThreadArchived(targetThreadId, true);
      await mobileSession.setThreadPinned(targetThreadId, false);

      await waitFor(async () => {
        const snap = await proc1!.getState();
        const sum = (snap.state.threads as any[]).find(t => t.id === targetThreadId);
        return sum?.archived === true && sum?.pinned === false && sum?.unreadCount === 0 ? sum : null;
      });

      // 4e. Desktop -> Mobile: Re-pin (so BOTH non-default `pinned: true` AND `archived: true` are active!)
      //     and verify Mobile sees both `pinned: true, archived: true` BEFORE Process #1 shuts down!
      await proc1.postAction({ kind: "setThreadPinned", threadId: targetThreadId, pinned: true });
      await waitFor(() => {
        const sum = mobileSession!.thread(targetThreadId)?.summary;
        return sum?.pinned === true && sum?.archived === true ? sum : null;
      });

      // 5. Plan & Subtask check on last-page machine m4 (respecting m4's auto_edit cap!)
      const planMd = "1. Add incremental resume\n2. Verify multi-process restart";
      const planHash = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(planMd))));
      await publishRec({
        item: "itm_plan_m4",
        kind: "plan_review",
        ts: Date.now(),
        status: "waiting",
        data: {
          request: "pln_m4_1",
          bind: "bind_m4_1",
          title: "Last-Page M4 Plan",
          markdown: planMd,
          planHash,
          modes: ["read_only", "approval_required", "auto_edit", "full_access"],
          currentMode: "auto_edit",
        },
      });
      await publishRec({
        item: "itm_task_m4",
        kind: "task",
        ts: Date.now(),
        status: "running",
        data: {
          task: "tsk_m4_1",
          attempt: "tsk_m4_1.a1",
          title: "Verify cold restart",
          target: m4.device,
          runtime: "claude",
          mode: "auto_edit",
          state: "running",
          summary: "Running checks on Delta M4",
        },
      });
      await waitFor(async () => {
        const snap = await proc1!.getState();
        const tl = snap.threadDetails[targetThreadId]?.timeline as any[];
        const plan = tl?.find(it => it.kind === "plan_review" && it.request_id === "pln_m4_1");
        const task = (snap.state.subtasks as any[])?.find(s => s.id === "tsk_m4_1");
        return plan && task ? { plan, task } : null;
      });
      // Mark read up to the Plan & Subtask records too so cold restart starts read with pinned=true, archived=true!
      await proc1.postAction({ kind: "markThreadRead", threadId: targetThreadId });
      await waitFor(() => mobileSession!.thread(targetThreadId)?.summary.unread === 0);

      const preRestartSnap = await proc1.getState();
      const planCard = (preRestartSnap.threadDetails[targetThreadId].timeline as any[]).find(
        it => it.kind === "plan_review" && it.request_id === "pln_m4_1",
      );
      expect(planCard.allowed_modes).not.toContain("full_access");
      expect(planCard.allowed_modes).toContain("auto_edit");

      // Record exact seq before shutting down Process #1
      const prevRecSeq = recSeq;
      const proc1DeviceId = proc1.ready.deviceId;

      // 6. TRUE COLD RESTART: Completely exit Rust Process #1 (zero shared memory!)
      const exitCode1 = await proc1.quit();
      expect(exitCode1).toBe(0);
      proc1 = null;

      // Verify on-disk security: SQLCipher DB is encrypted (no SQLite magic, no plaintext messages),
      // and credentials.enc is authenticated ciphertext (not plaintext JSON or secrets)!
      const filesOnDisk = readdirSync(dataDir);
      expect(filesOnDisk).toContain("client.sqlite");
      expect(filesOnDisk).toContain("credentials.enc");
      const sqliteBytes = readFileSync(join(dataDir, "client.sqlite"));
      expect(sqliteBytes.subarray(0, 15).toString("utf8")).not.toBe("SQLite format 3");
      const sqliteUtf8 = sqliteBytes.toString("latin1");
      expect(sqliteUtf8).not.toContain("Hello streaming world! Final verified.");
      expect(sqliteUtf8).not.toContain("Last-Page M4 Sync Thread");
      const credBytes = readFileSync(join(dataDir, "credentials.enc")).toString("latin1");
      expect(credBytes).not.toContain("sign_seed");
      expect(credBytes).not.toContain("box_secret");
      expect(credBytes).not.toContain(proc1DeviceId);

      // 7. Spawn brand-new independent OS Process #2 against the SAME dataDir + credKeyFile, OFFLINE,
      // WITHOUT passing --account, --relay, or --live (proves real auto-discovery from persisted SQLCipher)!
      proc2 = await spawnDesktopProbe([
        "--offline",
        "--data-dir",
        dataDir,
        "--credential-key-file",
        credKeyFile,
        "--web-dist",
        WEB_DIST_DIR,
      ]);

      // Verify Process #2 restored the EXACT same device identity and non-default verified state OFFLINE!
      expect(proc2.ready.deviceId).toBe(proc1DeviceId);
      const offlineSnap = await proc2.getState();
      // Verify REAL DesktopBridgeDataSource projection against Process #2's offline snapshot!
      const offlineUi = new DesktopBridgeDataSource(
        {
          baseUrl: proc2.ready.webHostUrl,
          token: proc2.token,
          client: "bosun-desktop",
          artifactExternalBrowser: true,
        },
        offlineSnap as any,
      );
      expect(offlineUi.connection()).toBe("offline");
      expect(offlineUi.accountId).toBe(keys.account);
      expect(offlineUi.deviceId).toBe(proc1DeviceId);
      expect(offlineUi.machines()).toHaveLength(4);
      const projectedOfflineThread = offlineUi.thread(targetThreadId);
      expect(projectedOfflineThread?.summary.title).toBe("Last-Page M4 Sync Thread");
      expect(projectedOfflineThread?.summary.pinned).toBe(true);
      expect(projectedOfflineThread?.summary.archived).toBe(true);
      expect(projectedOfflineThread?.summary.unread).toBe(0);
      const projectedOfflinePlan = projectedOfflineThread?.items.find(
        it => it.kind === "plan_review" && it.requestId === "pln_m4_1",
      );
      expect(projectedOfflinePlan?.kind === "plan_review" && projectedOfflinePlan.allowedModes).not.toContain("full_access");
      expect(projectedOfflinePlan?.kind === "plan_review" && projectedOfflinePlan.allowedModes).toContain("auto_edit");
      offlineUi.close();

      expect(offlineSnap.state.connectionState?.kind).toBe("disconnected");
      expect(offlineSnap.state.authState?.device_id).toBe(proc1DeviceId);
      expect(offlineSnap.state.authState?.account_id).toBe(keys.account);
      expect((offlineSnap.state.machines as any[]).length).toBe(4);
      expect((offlineSnap.state.machines as any[]).some(m => m.id === m4.device && m.name === "Delta M4 Last-Page")).toBe(true);
      const offlineThrSummary = (offlineSnap.state.threads as any[]).find(t => t.id === targetThreadId);
      expect(offlineThrSummary).toBeTruthy();
      expect(offlineThrSummary.title).toBe("Last-Page M4 Sync Thread");
      // Prove non-default `true` pin & archive AND persisted `readUpTo` survive offline relaunch!
      expect(offlineThrSummary.pinned).toBe(true);
      expect(offlineThrSummary.archived).toBe(true);
      expect(offlineThrSummary.unreadCount).toBe(0);
      const offlineTimeline = offlineSnap.threadDetails[targetThreadId]?.timeline as any[];
      expect(offlineTimeline.some(it => it.id === "itm_a1" && it.markdown === "Hello streaming world! Final verified." && !it.streaming)).toBe(true);
      expect(offlineTimeline.some(it => it.id === "itm_a2" && it.interrupted === true && !it.streaming)).toBe(true);
      expect(offlineTimeline.some(it => it.kind === "plan_review" && it.request_id === "pln_m4_1")).toBe(true);
      expect((offlineSnap.state.subtasks as any[]).some(s => s.id === "tsk_m4_1")).toBe(true);
      // Confirm Web bridge snapshot never leaks private key fields!
      const snapStr = JSON.stringify(offlineSnap);
      expect(snapStr).not.toContain("signSeed");
      expect(snapStr).not.toContain("boxSecret");
      expect(snapStr).not.toContain("sign_seed");
      expect(snapStr).not.toContain("box_secret");

      // 8. Mutate the REAL relay while Process #2 is OFFLINE:
      //    - 1 new dev entry (seq 9)
      //    - 1 new incremental record on m4 (seq prevRecSeq + 1)
      //    - 1 new mobile meta update (restore archived: false while keeping pinned: true)
      const addExtra = addEntry(list, deviceSigner(mobileDevice), joinRequest(extraClient, keys.account), Date.now());
      list.append(addExtra);
      adminWs.send(addExtra);
      await adminWs.take("dev_appended");
      adminWs.close();

      await publishRec({
        item: "itm_delta_after_restart",
        kind: "assistant_message",
        ts: Date.now(),
        status: "completed",
        data: { text: "Incremental delta delivered after cold restart!" },
      });
      await mobileSession.setThreadArchived(targetThreadId, false);

      // Clear wire-tap logs, then connect Process #2 and prove INCREMENTAL-ONLY resume!
      wireTap.clearLogs();
      const conn2 = await proc2.sendCmd({ cmd: "connect" });
      expect(conn2.ok).toBe(true);

      await waitFor(async () => {
        const snap = await proc2!.getState();
        const sum = (snap.state.threads as any[]).find(t => t.id === targetThreadId);
        const tl = snap.threadDetails[targetThreadId]?.timeline as any[];
        return sum?.pinned === true &&
            sum?.archived === false &&
            sum?.unreadCount > 0 &&
            tl?.some(it => it.id === "itm_delta_after_restart" && it.markdown === "Incremental delta delivered after cold restart!")
          ? snap
          : null;
      }, 10_000);

      // Wire-level proof: Process #2 requested ONLY incremental cursors (zero full replay!)
      const devsReq = wireTap.sentByClient.find(m => m.t === "devs");
      const grantsReq = wireTap.sentByClient.find(m => m.t === "grants");
      const subReq = wireTap.sentByClient.find(m => m.t === "sub" && m.thread === targetThreadId);
      expect(devsReq?.after).toBe(prevDevHeadSeq);
      expect(Number(grantsReq?.after)).toBeGreaterThan(0);
      expect(subReq?.after).toBe(prevRecSeq);
      expect((subReq?.metaResume as any)?.after?.seq).toBeGreaterThan(0);

      // Server only delivered the 1 incremental record (NOT seq 1..prevRecSeq) and ZERO duplicate timeline items!
      const recFramesSentToProc2 = wireTap.sentByServer.filter(m => m.t === "rec" && m.thread === targetThreadId);
      expect(recFramesSentToProc2).toHaveLength(1);
      expect(recFramesSentToProc2[0]?.seq).toBe(prevRecSeq + 1);

      const finalSnap = await proc2.getState();
      const onlineUi = new DesktopBridgeDataSource(
        {
          baseUrl: proc2.ready.webHostUrl,
          token: proc2.token,
          client: "bosun-desktop",
          artifactExternalBrowser: true,
        },
        finalSnap as any,
      );
      expect(onlineUi.connection()).toBe("connected");
      expect(onlineUi.accountId).toBe(keys.account);
      expect(onlineUi.deviceId).toBe(proc1DeviceId);
      expect(onlineUi.thread(targetThreadId)?.summary.pinned).toBe(true);
      expect(onlineUi.thread(targetThreadId)?.summary.archived).toBe(false);
      expect(onlineUi.thread(targetThreadId)?.summary.unread).toBeGreaterThan(0);
      onlineUi.close();

      const finalTl = finalSnap.threadDetails[targetThreadId].timeline as any[];
      expect(finalTl.filter(it => it.id === "itm_a1")).toHaveLength(1);
      expect(finalTl.filter(it => it.id === "itm_plan_m4" || it.request_id === "pln_m4_1")).toHaveLength(1);
      expect(finalTl.filter(it => it.id === "itm_delta_after_restart")).toHaveLength(1);
      expect((finalSnap.state.machines as any[]).length).toBe(4);

      // Verify unread parity across BOTH Rust Desktop & Mobile Web for `notice` (not unread) vs `secret_request` (unread)!
      await proc2.postAction({ kind: "markThreadRead", threadId: targetThreadId });
      await waitFor(() => mobileSession!.thread(targetThreadId)?.summary.unread === 0);
      await publishRec({
        item: "itm_quiet_notice",
        kind: "notice",
        ts: Date.now(),
        status: "completed",
        data: { title: "Quiet status note", body: "Should not trigger unread badge" },
      });
      await waitFor(async () => {
        const snap = await proc2!.getState();
        const tl = snap.threadDetails[targetThreadId]?.timeline as any[];
        const mobileHas = mobileSession!.thread(targetThreadId)?.items.some(i => i.id === "itm_quiet_notice");
        return tl?.some(i => i.id === "itm_quiet_notice") && mobileHas ? snap : null;
      });
      expect((await proc2.getState()).state.threads.find((t: any) => t.id === targetThreadId)?.unreadCount).toBe(0);
      expect(mobileSession!.thread(targetThreadId)?.summary.unread).toBe(0);

      await publishRec({
        item: "itm_secret_unread_check",
        kind: "secret_request",
        ts: Date.now(),
        status: "waiting",
        data: { label: "API_TOKEN", reason: "Verify secret_request unread parity" },
      });
      await waitFor(async () => {
        const snap = await proc2!.getState();
        const dUnread = snap.state.threads.find((t: any) => t.id === targetThreadId)?.unreadCount ?? 0;
        const mUnread = mobileSession!.thread(targetThreadId)?.summary.unread ?? 0;
        return dUnread > 0 && mUnread > 0 ? snap : null;
      });
      await mobileSession!.markThreadRead(targetThreadId);
      await waitFor(async () => {
        const snap = await proc2!.getState();
        return snap.state.threads.find((t: any) => t.id === targetThreadId)?.unreadCount === 0 ? snap : null;
      });

      const exitCode2 = await proc2.quit();
      expect(exitCode2).toBe(0);
      proc2 = null;

      // 9. Process #3: default ONLINE relaunch (no --offline flag) -> auto-connects & resumes incrementally!
      wireTap.clearLogs();
      const beforeThird = recSeq;
      await publishRec({
        item: "itm_online_start",
        kind: "assistant_message",
        ts: Date.now(),
        status: "completed",
        data: { text: "Verified default online relaunch" },
      });
      proc2 = await spawnDesktopProbe([
        "--data-dir",
        dataDir,
        "--credential-key-file",
        credKeyFile,
        "--web-dist",
        WEB_DIST_DIR,
      ]);
      expect(proc2.ready.deviceId).toBe(proc1DeviceId);
      expect(proc2.ready.shouldAutoConnect).toBe(true);
      const thirdTimeline = await waitFor(async () => {
        const s = await proc2!.getState();
        const tl = s.threadDetails[targetThreadId]?.timeline as any[] | undefined;
        return tl?.some(i => i.id === "itm_online_start") ? tl : null;
      }, 10_000);
      expect(thirdTimeline.filter(i => i.id === "itm_online_start")).toHaveLength(1);
      expect(thirdTimeline.filter(i => i.id === "itm_delta_after_restart")).toHaveLength(1);
      const thirdSub = wireTap.sentByClient.find(m => m.t === "sub" && m.thread === targetThreadId);
      expect(thirdSub?.after).toBe(beforeThird);
      const thirdRecs = wireTap.sentByServer.filter(m => m.t === "rec" && m.thread === targetThreadId);
      expect(thirdRecs).toHaveLength(1);
      expect(thirdRecs[0]?.seq).toBe(beforeThird + 1);
      expect(await proc2.quit()).toBe(0);
      proc2 = null;
    } finally {
      if (proc1) await proc1.quit().catch(() => {});
      if (proc2) await proc2.quit().catch(() => {});
      mobileSession?.close();
      machine4Ws?.close();
      wireTap.stop();
      relay.stop();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("WebLiveSession enforces zero-progress pagination stall guard and DesktopBridgeDataSource avoids duplicate streaming bubbles", async () => {
    // 1. Zero-progress pagination stall guard on WebLiveSession (`devs_end`, `grants_end`, `discs_end`)
    const { keys } = createAccount();
    const mobile = createDevice("client");
    const mobileKeys = new MemoryDeviceKeyStore();
    await saveDeviceKeys(mobileKeys, mobile);
    const seenReqs = new Map<string, number>();

    const stallServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response("ws only", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          const t = String(msg.t ?? "");
          seenReqs.set(t, (seenReqs.get(t) ?? 0) + 1);
          if (t === "hello") {
            ws.send(JSON.stringify({ v: 0, t: "challenge", nonce: b64u(crypto.getRandomValues(new Uint8Array(32))), relay: `ws://127.0.0.1:${stallServer.port}`, at: Date.now() }));
          } else if (t === "auth") {
            ws.send(JSON.stringify({ v: 0, t: "welcome", device: mobile.device, online: [], metaResume: true }));
          } else if (t === "devs") {
            // Zero-progress devs_end: more=true with next===after!
            ws.send(JSON.stringify({ v: 0, t: "devs_end", account: keys.account, after: msg.after ?? 0, count: 0, next: msg.after ?? 0, more: true, head: 0 }));
          } else if (t === "grants") {
            ws.send(JSON.stringify({ v: 0, t: "grants_end", count: 0, next: msg.after ?? 0, more: true }));
          } else if (t === "discs") {
            ws.send(JSON.stringify({ v: 0, t: "discs_end", account: keys.account, count: 0, next: msg.after ?? "", more: true }));
          }
        },
      },
    });

    const session = new WebLiveSession({
      relayUrl: `ws://127.0.0.1:${stallServer.port}/ws`,
      accountId: keys.account,
      keyStore: mobileKeys,
      localStore: new MemoryLocalStore(),
      allowInsecureLoopback: true,
    });
    try {
      await session.start();
      // Wait for all three paginated streams (`devs`, `grants`, `discs`) to actually issue their request
      // before asserting each stopped at exactly 1 (never falsely passing on 0!).
      await waitFor(
        () =>
          (seenReqs.get("devs") ?? 0) >= 1 &&
            (seenReqs.get("grants") ?? 0) >= 1 &&
            (seenReqs.get("discs") ?? 0) >= 1
            ? true
            : null,
        5_000,
      );
      await new Promise(r => setTimeout(r, 200));
      expect(seenReqs.get("devs")).toBe(1);
      expect(seenReqs.get("grants")).toBe(1);
      expect(seenReqs.get("discs")).toBe(1);
    } finally {
      session.close();
      stallServer.stop(true);
    }

    // 2. DesktopBridgeDataSource: maps ALL Rust ConnectionState & AuthState variants (clears stale identity on sign-out,
    //    keeps legacy compatibility), prevents duplicate streaming bubbles, preserves `interrupted`, and dispatches meta actions!
    const dispatchedActions: Record<string, unknown>[] = [];
    const baseSnapshot = {
      state: {
        connectionState: { kind: "disconnected" },
        authState: { kind: "signed_in", account_id: "acc_rust_1", device_id: "dev_rust_1", email: "u@bosun.test" },
        machines: [],
        projects: [],
        threads: [
          {
            id: "thr_bridge_1",
            title: "Bridge Streaming & Meta Thread",
            machineId: "dev_m1",
            machineName: "Studio Mac",
            runtime: "claude",
            model: "claude-sonnet-4-6",
            permissionMode: "auto_edit",
            workspaceMode: "worktree",
            badge: null,
            pendingAttentionCount: 0,
            updatedAtMs: Date.now(),
            unreadCount: 1,
            pinned: false,
            archived: false,
            preview: "Streaming chunk",
          },
        ],
        attention: [],
        subtasks: [],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {
        thr_bridge_1: {
          summary: {
            id: "thr_bridge_1",
            title: "Bridge Streaming & Meta Thread",
            machineId: "dev_m1",
            machineName: "Studio Mac",
            runtime: "claude",
            model: "claude-sonnet-4-6",
            permissionMode: "auto_edit",
            workspaceMode: "worktree",
            badge: null,
            pendingAttentionCount: 0,
            updatedAtMs: Date.now(),
            unreadCount: 1,
            pinned: false,
            archived: false,
            preview: "Streaming chunk",
          },
          isRunning: true,
          streamingText: "Streaming chunk",
          timeline: [
            {
              kind: "assistant_message",
              id: "itm_stream_1",
              markdown: "Streaming chunk",
              streaming: true,
              interrupted: false,
              ts_ms: Date.now(),
            },
            {
              kind: "assistant_message",
              id: "itm_int_1",
              markdown: "Partial stopped",
              streaming: false,
              interrupted: true,
              ts_ms: Date.now() - 1000,
            },
          ],
          queuedMessages: [],
        },
      },
      artifactPreviews: {},
    };

    const bridgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/desktop/action") {
          const body = (await req.json()) as Record<string, unknown>;
          dispatchedActions.push(body);
          // On setThreadArchived, simulate transition to signed_out to prove stale identity clears!
          const nextSnap = body.kind === "setThreadArchived"
            ? {
                ...baseSnapshot,
                state: {
                  ...baseSnapshot.state,
                  connectionState: { kind: "reconnecting", attempt: 2, next_retry_ms: 1000 },
                  authState: { kind: "signed_out" },
                },
              }
            : baseSnapshot;
          return Response.json({ ok: true, outcome: { kind: "ok" }, snapshot: nextSnap });
        }
        return Response.json(baseSnapshot);
      },
    });

    try {
      const cfg = { baseUrl: `http://127.0.0.1:${bridgeServer.port}`, token: "tok_test_bridge", client: "bosun-desktop" as const };
      const bridge = new DesktopBridgeDataSource(cfg, baseSnapshot as any);
      expect(bridge.connection()).toBe("offline");
      expect(bridge.accountId).toBe("acc_rust_1");
      expect(bridge.deviceId).toBe("dev_rust_1");

      // Check remaining Rust ConnectionState variants & legacy compatibility
      for (const [wire, expected] of [
        [{ kind: "connecting" }, "connecting"],
        [{ kind: "reconnecting", attempt: 1, next_retry_ms: 500 }, "reconnecting"],
        [{ kind: "connected" }, "connected"],
        [{ kind: "demo" }, "connected"],
        ["disconnected", "offline"],
        ["connected", "connected"],
      ] as const) {
        const probe = new DesktopBridgeDataSource(cfg, {
          ...baseSnapshot,
          state: {
            ...baseSnapshot.state,
            connectionState: wire,
            authState: { accountId: "acc_legacy", deviceId: "dev_legacy" },
          },
        } as any);
        expect(probe.connection()).toBe(expected);
        expect(probe.accountId).toBe("acc_legacy");
        expect(probe.deviceId).toBe("dev_legacy");
        probe.close();
      }

      const thr = bridge.thread("thr_bridge_1");
      expect(thr).toBeTruthy();
      const streamingAssistants = thr!.items.filter(i => i.kind === "assistant" && i.streaming);
      expect(streamingAssistants).toHaveLength(1);
      expect(streamingAssistants[0]?.id).toBe("itm_stream_1");
      const interruptedAssistant = thr!.items.find(i => i.kind === "assistant" && i.id === "itm_int_1");
      expect(interruptedAssistant?.kind === "assistant" && interruptedAssistant.interrupted).toBe(true);

      await bridge.markThreadRead("thr_bridge_1");
      await bridge.setThreadPinned("thr_bridge_1", true);
      await bridge.setThreadArchived("thr_bridge_1", true);
      // After signed_out + reconnecting snapshot returned from action, stale accountId/deviceId MUST clear!
      expect(bridge.connection()).toBe("reconnecting");
      expect(bridge.accountId).toBeUndefined();
      expect(bridge.deviceId).toBeUndefined();
      expect(dispatchedActions).toEqual([
        { kind: "markThreadRead", threadId: "thr_bridge_1" },
        { kind: "setThreadPinned", threadId: "thr_bridge_1", pinned: true },
        { kind: "setThreadArchived", threadId: "thr_bridge_1", archived: true },
      ]);
      bridge.close();
    } finally {
      bridgeServer.stop(true);
    }
  });

  test("bilateral cross-client device approval across REAL Mac (bosun-desktop) and fresh Web in BOTH directions (Mac -> Web AND Web -> Mac)", async () => {
    if (!existsSync(join(WEB_DIST_DIR, "index.html"))) {
      const webBuild = Bun.spawnSync(["bun", "run", "--cwd", "apps/web", "build"], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (webBuild.exitCode !== 0) {
        throw new Error(`bun run --cwd apps/web build failed:\n${webBuild.stderr.toString()}`);
      }
    }
    if (!existsSync(PROBE_BIN)) {
      const cargoArgs = [
        "build",
        "--locked",
        "--no-default-features",
        "--manifest-path",
        "apps/desktop/Cargo.toml",
        "-p",
        "bosun-desktop",
        "--example",
        "desktop_sync_probe",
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
        throw new Error(`cargo build desktop_sync_probe failed:\n${build.stderr.toString()}`);
      }
    }

    const allocatePort = (): number => {
      const p = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
      const port = p.port!;
      void p.stop(true);
      return port;
    };

    const createJarFetch = (origin: string): FetchLike => {
      const cookies = new Map<string, string>();
      return async (input, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set("Origin", origin);
        if (cookies.size > 0) {
          headers.set("Cookie", [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "));
        }
        const resp = await fetch(input, { ...init, headers });
        for (const sc of resp.headers.getSetCookie()) {
          const [first, ...attrs] = sc.split(";").map(s => s.trim());
          if (!first) continue;
          const idx = first.indexOf("=");
          if (idx <= 0) continue;
          const name = first.slice(0, idx).trim();
          const val = first.slice(idx + 1).trim();
          if (val === "" || attrs.some(a => a.toLowerCase() === "max-age=0")) cookies.delete(name);
          else cookies.set(name, val);
        }
        return resp;
      };
    };

    const bridgeFetchFor = (origin: string): FetchLike => (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("Origin", origin);
      return fetch(input, { ...init, headers });
    };

    const port = allocatePort();
    const httpOrigin = `http://127.0.0.1:${port}`;
    const auth = testAccountAuth("open");
    auth.options.origin = httpOrigin;
    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
    });

    const tmpRoot = mkdtempSync(join(tmpdir(), "bosun-pair-bilateral-"));
    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

      // =========================================================================
      // DIRECTION 1: Packaged Mac (Rust ClientEngine Sponsor) -> Fresh Web Joiner
      // =========================================================================
      const mac1Dir = join(tmpRoot, "mac1");
      const mac1CredKey = join(tmpRoot, "mac1.cred.key");
      writeFileSync(mac1CredKey, new Uint8Array(32).fill(0x55));
      chmodSync(mac1CredKey, 0o600);
      const mac1Probe = await spawnDesktopProbe([
        "--relay",
        wsUrl,
        "--data-dir",
        mac1Dir,
        "--credential-key-file",
        mac1CredKey,
        "--web-dist",
        WEB_DIST_DIR,
      ]);
      const mac1Bridge = new DesktopBridgeDataSource(
        { baseUrl: mac1Probe.ready.webHostUrl, token: mac1Probe.token, client: "bosun-desktop" },
        (await mac1Probe.getState()) as any,
        { fetchImpl: bridgeFetchFor(mac1Probe.ready.webHostUrl) },
      );
      mac1Bridge.startEvents();

      try {
        expect(mac1Bridge.authStateKind()).toBe("signed_out");
        const email1 = "mac-to-web@example.test";
        await mac1Bridge.sendDesktopEmailOtp(httpOrigin, email1);
        const otpMac1 = auth.sent.get(email1);
        expect(typeof otpMac1).toBe("string");
        const macSignIn = await mac1Bridge.signInDesktopEmailOtp(httpOrigin, email1, otpMac1!);
        expect(macSignIn.kind).toBe("signedIn");
        if (macSignIn.kind !== "signedIn") throw new Error("expected mac signedIn");
        const account1 = macSignIn.accountId;

        await waitFor(() => (mac1Bridge.connection() === "connected" ? true : null), 10_000);
        await waitFor(() => (mac1Bridge.devices().some(d => d.current && d.online === true) ? true : null), 10_000);
        const mac1DeviceId = mac1Bridge.deviceId!;

        // Fresh Web browser verifies Email OTP on the same account -> sees online Mac sponsor!
        const webClient1 = new WebAccountClient({
          relayUrl: wsUrl,
          allowInsecureLoopback: true,
          fetchImpl: createJarFetch(httpOrigin),
        });
        await webClient1.sendEmailOtp(email1);
        const webLookup1 = await webClient1.verifyEmailOtp(email1, auth.sent.get(email1)!);
        expect(webLookup1.accountId).toBe(account1);
        expect(webLookup1.sponsorOnline).toBe(true);

        // Decline first attempt on Mac -> Web rejects cleanly without enrolling.
        const webDeclineHandle = await webClient1.startSecondaryPairing({
          accountId: account1,
          deviceName: "Safari MacBook",
          platform: "web",
        });
        expect(webDeclineHandle.autoCompleting).toBe(true);
        const macPromptDecline = await waitFor(() => mac1Bridge.pendingDeviceJoins()[0], 10_000);
        expect(macPromptDecline.device).toBe(webDeclineHandle.device.device);
        expect(macPromptDecline.sas).toBe(webDeclineHandle.sas);
        await mac1Bridge.respondDeviceJoin(macPromptDecline.id, false);
        await expect(webDeclineHandle.waitForCompletion()).rejects.toThrow();
        await waitFor(() => (mac1Bridge.pendingDeviceJoins().length === 0 ? true : null), 5_000);

        // Approve second attempt on Mac -> Web completes automatically & verifies active account key grant!
        const webApproveHandle = await webClient1.startSecondaryPairing({
          accountId: account1,
          deviceName: "Safari MacBook",
          platform: "web",
        });
        expect(webApproveHandle.autoCompleting).toBe(true);
        const macPromptApprove = await waitFor(() => mac1Bridge.pendingDeviceJoins()[0], 10_000);
        expect(macPromptApprove.device).toBe(webApproveHandle.device.device);
        expect(macPromptApprove.name).toBe("Safari MacBook");
        expect(macPromptApprove.sas).toBe(webApproveHandle.sas);
        await mac1Bridge.respondDeviceJoin(macPromptApprove.id, true);

        const webPairResult = await webApproveHandle.waitForCompletion();
        expect(webPairResult.account).toBe(account1);
        expect(webPairResult.list.isActive(webApproveHandle.device.device)).toBe(true);

        // Newly approved Web opens live session and verifies BOTH devices are active & online!
        const webKeys1 = new MemoryDeviceKeyStore();
        const webStore1 = new MemoryLocalStore();
        await saveDeviceKeys(webKeys1, webApproveHandle.device);
        await prepareAccountLocalStore(webStore1, account1);
        const webLive1 = new WebLiveSession({
          relayUrl: wsUrl,
          accountId: account1,
          keyStore: webKeys1,
          localStore: webStore1,
          allowInsecureLoopback: true,
          requireExistingKeys: true,
          initialDeviceEntries: webPairResult.list.entries,
        });
        try {
          await webLive1.start();
          await webLive1.waitForAuth(10_000);
          expect(webLive1.devices().find(d => d.current)?.online).toBe(true);
          expect(webLive1.devices().filter(d => d.revokedAt === undefined).map(d => d.device).sort()).toEqual(
            [mac1DeviceId, webApproveHandle.device.device].sort(),
          );
        } finally {
          webLive1.close();
        }
      } finally {
        mac1Bridge.close();
        await mac1Probe.quit();
      }

      // =========================================================================
      // DIRECTION 2: Web (WebLiveSession Sponsor) -> Fresh Packaged Mac Joiner
      // =========================================================================
      const email2 = "web-to-mac@example.test";
      const webKeys2 = new MemoryDeviceKeyStore();
      const webRecoverySync2 = new MemoryRecoverySyncStore();
      const webStore2 = new MemoryLocalStore();
      const webClient2 = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: createJarFetch(httpOrigin),
      });
      await webClient2.sendEmailOtp(email2);
      const webLookup2 = await webClient2.verifyEmailOtp(email2, auth.sent.get(email2)!);
      expect(webLookup2.accountId).toBeNull();
      const enrolledWeb2 = await webClient2.completeFirstDeviceDirectly({
        recoverySync: webRecoverySync2,
        loginIdentity: email2,
        expectedAccountId: null,
        onDeviceReady: async dev => {
          await webKeys2.clear();
          await saveDeviceKeys(webKeys2, dev);
        },
      });
      const account2 = enrolledWeb2.accountId;
      await prepareAccountLocalStore(webStore2, account2);
      const webSponsor2 = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: account2,
        keyStore: webKeys2,
        localStore: webStore2,
        allowInsecureLoopback: true,
        requireExistingKeys: true,
        initialDeviceEntries: enrolledWeb2.list.entries,
      });

      const mac2Dir = join(tmpRoot, "mac2");
      const mac2CredKey = join(tmpRoot, "mac2.cred.key");
      writeFileSync(mac2CredKey, new Uint8Array(32).fill(0x66));
      chmodSync(mac2CredKey, 0o600);
      const mac2Probe = await spawnDesktopProbe([
        "--relay",
        wsUrl,
        "--data-dir",
        mac2Dir,
        "--credential-key-file",
        mac2CredKey,
        "--web-dist",
        WEB_DIST_DIR,
      ]);
      const mac2Bridge = new DesktopBridgeDataSource(
        { baseUrl: mac2Probe.ready.webHostUrl, token: mac2Probe.token, client: "bosun-desktop" },
        (await mac2Probe.getState()) as any,
        { fetchImpl: bridgeFetchFor(mac2Probe.ready.webHostUrl) },
      );
      mac2Bridge.startEvents();

      try {
        await webSponsor2.start();
        await webSponsor2.waitForAuth(10_000);
        expect(webSponsor2.devices().find(d => d.current)?.online).toBe(true);

        // Fresh Mac signs in with Email OTP for the existing Web-created account -> EnrollmentRequired!
        await mac2Bridge.sendDesktopEmailOtp(httpOrigin, email2);
        const otpMac2 = auth.sent.get(email2);
        expect(typeof otpMac2).toBe("string");
        const macOutcome2 = await mac2Bridge.signInDesktopEmailOtp(httpOrigin, email2, otpMac2!);
        expect(macOutcome2.kind).toBe("enrollmentRequired");
        if (macOutcome2.kind !== "enrollmentRequired") throw new Error("expected enrollmentRequired on fresh Mac");
        expect(macOutcome2.accountId).toBe(account2);
        expect(macOutcome2.sponsorOnline).toBe(true);

        // Fresh Mac requests approval from online Web sponsor -> exact matching 6-digit SAS!
        const macPairing = await mac2Bridge.startDesktopPairing(httpOrigin, account2, email2);
        expect(macPairing.autoCompleting).toBe(true);
        expect(macPairing.sas).toMatch(/^\d{6}$/);

        const webPrompt = await waitFor(() => webSponsor2.pendingDeviceJoins()[0], 10_000);
        expect(webPrompt.sas).toBe(macPairing.sas);

        // Online Web sponsor approves Mac -> Mac finishes automatically, binds account & connects live!
        await webSponsor2.respondDeviceJoin(webPrompt.id, true);
        await waitFor(
          () => (mac2Bridge.authStateKind() === "signed_in" && mac2Bridge.connection() === "connected" ? true : null),
          15_000,
        );
        expect(mac2Bridge.accountId).toBe(account2);
        await waitFor(() => {
          const active = mac2Bridge.devices().filter(d => d.revokedAt === undefined);
          return active.length === 2 ? active : null;
        }, 10_000);
        expect(mac2Bridge.devices().find(d => d.current)?.online).toBe(true);
        expect(mac2Bridge.devices().map(d => d.device).sort()).toEqual(
          [enrolledWeb2.device.device, mac2Bridge.deviceId!].sort(),
        );
      } finally {
        mac2Bridge.close();
        await mac2Probe.quit();
        webSponsor2.close();
      }
    } finally {
      await relay.stop();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
