import { describe, expect, test } from "bun:test";
import {
  accountKey,
  addEntry,
  buildCommand,
  buildDiscovery,
  buildGrant,
  commitThreadKey,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  keyActiveEntry,
  newKey,
  newThread,
  openCommand,
  type PushDelivery,
} from "@bosun/identity";
import { b64u, buildRecord, genesisHash, parseRetryAction, relayAuthResponse, retryActionDigest } from "@bosun/protocol";
import { sha256 } from "@bosun/crypto";
import {
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
} from "../../packages/client-core/src/index.ts";
import { generateKeyPairSync } from "node:crypto";
import { sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { createVapidAuthorization, encryptWebPushPayload, parseVapidPrivateKey } from "../../apps/api/src/push/webpush.ts";

async function waitUntil(predicate: () => boolean, timeoutMs = 1_500, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function openMachineSocket(wsUrl: string, account: string, device: ReturnType<typeof createDevice>) {
  const ws = new WebSocket(wsUrl);
  const inbox: Record<string, unknown>[] = [];
  ws.onmessage = ({ data }) => {
    inbox.push(JSON.parse(String(data)) as Record<string, unknown>);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("machine ws failed"));
  });
  const take = async (type?: string): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const idx = type ? inbox.findIndex(m => m.t === type) : 0;
      if (idx >= 0 && inbox.length > idx) {
        return inbox.splice(idx, 1)[0]!;
      }
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for relay message ${type ?? "any"}`);
  };
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  send({ v: 0, t: "hello", mode: "device", account, device: device.device });
  const challenge = await take("challenge");
  send(relayAuthResponse(challenge, wsUrl, account, device.device, device.sign.seed, "device"));
  await take("welcome");
  return { send, take, inbox, close: () => ws.close() };
}

describe("Live Loopback E2E: Mobile Web PWA (@bosun/client-core) <-> Account Relay <-> Machine + Web Push", () => {
  test("runs full CORS, VAPID discovery, E2EE device sync, encrypted discovery/thread/approval, and Web Push delivery", async () => {
    const generated = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const vapidPem = generated.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const vapid = parseVapidPrivateKey(vapidPem);
    const webOrigin = "http://localhost:5173";
    const deliveredWebPushes: PushDelivery[] = [];

    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: [webOrigin],
      push: {
        capabilities: { apns: false, fcm: false, web: true, webPushPublicKey: vapid.publicKey },
        deliver: async delivery => {
          deliveredWebPushes.push(delivery);
          expect(delivery.provider).toBe("web");
          if (delivery.provider === "web") {
            const encrypted = encryptWebPushPayload({
              uaPublic: delivery.p256dh,
              authSecret: delivery.auth,
              plaintext: JSON.stringify({ v: 0, kind: delivery.kind, title: "Bosun", body: "A task needs your approval" }),
            });
            const authHeader = createVapidAuthorization({
              audience: new URL(delivery.endpoint).origin,
              subject: "mailto:ops@bosun.test",
              privateKey: vapid.key,
              publicKey: vapid.publicKey,
              nowSeconds: Math.floor(Date.now() / 1000),
            });
            expect(encrypted.byteLength).toBeGreaterThan(86);
            expect(authHeader.startsWith("vapid t=")).toBe(true);
          }
          return "accepted";
        },
      },
    });

    try {
      await relay.ready;
      const httpOrigin = `http://127.0.0.1:${relay.port}`;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

      // 1. CORS preflight & VAPID public key discovery via WebAccountClient
      const preflight = await fetch(`${httpOrigin}/v1/push/vapid-public-key`, {
        method: "OPTIONS",
        headers: { Origin: webOrigin, "Access-Control-Request-Method": "GET" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);

      const webAccount = new WebAccountClient({
        relayUrl: wsUrl,
        fetchImpl: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("Origin", webOrigin);
          return fetch(input, { ...init, headers });
        },
      });
      const fetchedVapid = await webAccount.fetchVapidPublicKey();
      expect(fetchedVapid).toBe(vapid.publicKey);

      // 2. Enroll account from allowed webOrigin via real Better Auth Email OTP + POST /v0/accounts!
      const request = webRequests(relay);
      const otpSend = await request("/api/auth/email-otp/send-verification-otp",
        { email: "live-pwa@example.test", type: "sign-in" }, { headers: { Origin: webOrigin } });
      expect(otpSend.status).toBe(200);
      const signInRes = await request("/api/auth/sign-in/email-otp",
        { email: "live-pwa@example.test", otp: auth.sent.get("live-pwa@example.test") }, { headers: { Origin: webOrigin } });
      expect(signInRes.status).toBe(200);
      const cookie = sessionCookie(signInRes);

      const { keys } = createAccount();
      const webDevice = createDevice("client");
      const machineDevice = createDevice("machine");

      const genesis = genesisEntry(keys, joinRequest(webDevice, keys.account), Date.now());
      let list = DeviceList.verify([genesis], { account: keys.account });

      const created = await request("/v0/accounts", genesis, { headers: { cookie, Origin: webOrigin } });
      expect(created.status).toBe(201);

      const addMachine = addEntry(list, deviceSigner(webDevice), joinRequest(machineDevice, keys.account), Date.now());
      list.append(addMachine);

      const acct = accountKey({ list, author: webDevice, at: Date.now() });
      list.append(acct.entry);

      // Upload machine add + account key commit + account-key grants + activation as authenticated webDevice!
      const adminWs = await openMachineSocket(wsUrl, keys.account, webDevice);
      for (const entry of [addMachine, acct.entry]) {
        adminWs.send(entry);
        await adminWs.take("dev_appended");
      }
      for (const g of acct.grants) {
        adminWs.send(g);
        await adminWs.take("granted");
      }
      const acctActive = keyActiveEntry(list, deviceSigner(webDevice), acct.material.key, Date.now());
      list.append(acctActive);
      adminWs.send(acctActive);
      await adminWs.take("dev_appended");
      adminWs.close();

      // 3. Connect Machine (bosund) to real relay, publish discovery, and an encrypted thread + approval
      const machineWs = await openMachineSocket(wsUrl, keys.account, machineDevice);

      // Publish encrypted machine discovery
      const disc = buildDiscovery({
        account: keys.account,
        author: machineDevice,
        seq: 1,
        accountKey: acct.material,
        inventory: {
          name: "MacBook Pro Live",
          at: Date.now(),
          projects: [{ id: "prj_live01", name: "bosun" }],
          runtimes: [
            { id: "claude", version: "2.1.48", login: "logged_in", healthy: true, accountCount: 1, limits: [] },
          ],
        },
      });
      machineWs.send(disc);
      await machineWs.take("disc_stored");

      // Create an encrypted thread, grant key to machine (self-pin) & webDevice, append encrypted records
      const thrDesc = newThread(keys.account, machineDevice.device);
      const threadId = thrDesc.thread;
      const thrMaterial = newKey(threadId);
      const thrCommit = commitThreadKey(thrMaterial, thrDesc, machineDevice);

      machineWs.send(buildGrant(thrCommit, { id: machineDevice.device, box: machineDevice.box.publicKey }, machineDevice, list));
      await machineWs.take("granted");
      machineWs.send(buildGrant(thrCommit, { id: webDevice.device, box: webDevice.box.publicKey }, machineDevice, list));
      await machineWs.take("granted");

      const writerKeys = { deviceId: machineDevice.device, signingSeed: machineDevice.sign.seed };
      const threadKey = { id: thrMaterial.key, key: thrMaterial.secret };

      const rec1 = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 1,
        prev: genesisHash(),
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_user_1",
          kind: "user_message",
          status: "completed",
          ts: Date.now(),
          data: { text: "Check live E2EE relay round-trip" },
        },
      });
      machineWs.send(rec1.envelope);
      await machineWs.take("appended");

      const rec2 = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 2,
        prev: rec1.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_approval_1",
          kind: "approval_request",
          status: "waiting",
          ts: Date.now(),
          data: {
            request: "req_live_001",
            type: "command",
            command: "cargo test --workspace",
            cwd: "/Users/dev/bosun",
            reason: "Run full GPUI verification suite",
          },
        },
      });
      machineWs.send(rec2.envelope);
      await machineWs.take("appended");

      // 4. Connect REAL WebLiveSession with allowed browser Origin!
      const keyStore = new MemoryDeviceKeyStore();
      await saveDeviceKeys(keyStore, webDevice);
      const localStore = new MemoryLocalStore();

      const webSession = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: keys.account,
        keyStore,
        localStore,
        allowInsecureLoopback: true,
        openSocket: url => new WebSocket(url, { headers: { Origin: webOrigin } } as unknown as string[]),
      });

      await webSession.start();
      await waitUntil(() => webSession.connection() === "connected", 5_000, "webSession connected");
      expect(webSession.getWebPushCapability()).toEqual({
        supported: true,
        vapidPublicKey: vapid.publicKey,
      });

      // Wait for E2EE discovery + encrypted thread records to decrypt and project
      await waitUntil(
        () => webSession.machines().some(m => m.id === machineDevice.device && m.name === "MacBook Pro Live"),
        5_000,
        "encrypted discovery projected",
      );
      await waitUntil(
        () => (webSession.thread(threadId)?.items.length ?? 0) === 2,
        5_000,
        "encrypted thread records projected",
      );

      const snap = webSession.thread(threadId)!;
      expect(snap.items[0]?.kind).toBe("user");
      expect(snap.items[1]?.kind).toBe("approval");

      // 5. Register Web Push over live authenticated WebSocket + trigger push_notify from machine!
      const webSub = {
        endpoint: "https://web.push.apple.com/QBS-e2e-live-subscription",
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      };
      const pushRegistered = await webSession.registerWebPush(webSub);
      expect(pushRegistered).toBe(true);

      machineWs.send({ v: 0, t: "push_notify", kind: "approval", id: b64u(crypto.getRandomValues(new Uint8Array(32))) });
      await waitUntil(() => deliveredWebPushes.length === 1, 5_000, "web push delivered");
      expect(deliveredWebPushes[0]).toEqual({
        provider: "web",
        endpoint: webSub.endpoint,
        p256dh: webSub.p256dh,
        auth: webSub.auth,
        kind: "approval",
      });

      // 6. Real bosund-strict machine command responder loop validating EVERY encrypted command
      //    from WebLiveSession and sending back real signed `command_result` acknowledgments!
      const READ_ONLY_HYDRATION_LIST_OPS: Readonly<Record<string, Record<string, unknown>>> = {
        wake_list: { jobs: [] },
        webhook_list: { webhooks: [] },
        plan_lifecycle_list: { plans: [] },
        child_decision_list: { decisions: [] },
        delivery_watch_list: { watches: [] },
        browser_share_list: { sessions: [] },
      };
      const EXPECTED_HYDRATION_OPS = Object.keys(READ_ONLY_HYDRATION_LIST_OPS).sort();
      const seenCmds: Record<string, unknown>[] = [];
      const resolvedRequests = new Set<string>();
      let planApproveExecutions = 0;

      const replyCommandResult = (
        replyTo: string,
        outcome: "accepted" | "rejected",
        reasonOrExtra?: string | Record<string, unknown>,
      ) => {
        const resEnv = buildCommand({
          list,
          from: machineDevice,
          to: webDevice.device,
          id: `res_${b64u(crypto.getRandomValues(new Uint8Array(12)))}`,
          body: outcome === "accepted"
            ? {
                op: "command_result",
                replyTo,
                outcome: "accepted",
                disposition: "applied",
                ...(typeof reasonOrExtra === "object" && reasonOrExtra ? reasonOrExtra : {}),
              }
            : {
                op: "command_result",
                replyTo,
                outcome: "rejected",
                reason: typeof reasonOrExtra === "string" ? reasonOrExtra : "rejected",
              },
        });
        machineWs.send(resEnv);
      };

      const tryAckReadOnlyHydrationOp = (
        envelopeId: string,
        body: Record<string, unknown>,
      ): string | null => {
        const op = typeof body.op === "string" ? body.op : "";
        const wirePayload = READ_ONLY_HYDRATION_LIST_OPS[op];
        if (!wirePayload) return null;
        expect(Object.keys(body).sort()).toEqual(["ckpt", "op"]);
        expect(body.ckpt).toMatchObject({ seq: expect.any(Number), hash: expect.any(String) });
        replyCommandResult(envelopeId, "accepted", wirePayload);
        return op;
      };

      const ackReadOnlyHydrationBatch = async (): Promise<string[]> => {
        const seen: string[] = [];
        for (let i = 0; i < EXPECTED_HYDRATION_OPS.length; i++) {
          const delivered = await machineWs.take("cmd");
          const opened = openCommand(delivered, { list, me: machineDevice });
          expect(opened.envelope.from).toBe(webDevice.device);
          const body = opened.body as Record<string, unknown>;
          const hydratedOp = tryAckReadOnlyHydrationOp(opened.envelope.id, body);
          expect(hydratedOp).not.toBeNull();
          seen.push(hydratedOp!);
        }
        return seen;
      };

      // Validate and ACK the 6 read-only discovery hydration list ops emitted after discovery.
      const initialHydrationOps = await ackReadOnlyHydrationBatch();
      expect(initialHydrationOps.sort()).toEqual(EXPECTED_HYDRATION_OPS);

      const handleNextMachineCmd = async () => {
        while (true) {
          const delivered = await machineWs.take("cmd");
          const opened = openCommand(delivered, { list, me: machineDevice });
          expect(opened.envelope.from).toBe(webDevice.device);
          const body = opened.body as Record<string, unknown>;
          if (tryAckReadOnlyHydrationOp(opened.envelope.id, body) !== null) {
            continue;
          }
          seenCmds.push(body);
          const op = body.op;
          if (op === "approve") {
            const reqId = String(body.request ?? "");
            if (resolvedRequests.has(reqId)) {
              replyCommandResult(opened.envelope.id, "rejected", "already_resolved");
              return body;
            }
            if (body.bind === "bad_bind_reject") {
              replyCommandResult(opened.envelope.id, "rejected", "bind_mismatch");
              return body;
            }
            resolvedRequests.add(reqId);
            if (body.decision === "approve_once" && typeof body.planHash === "string") {
              planApproveExecutions++;
            }
            replyCommandResult(opened.envelope.id, "accepted");
            return body;
          }
          if (op === "thread_create") {
            expect(body.project).toBeNull();
            expect(body.workspace).toBeUndefined();
            expect(body.text).toBeUndefined();
            if (body.runtime === "agy") {
              expect(body.mode).toBe("approval_required");
              expect(body.profile).toBe("agy_native_default");
            } else {
              expect(body.mode).toBe("auto_edit");
              expect(body.profile).toBeUndefined();
            }
            replyCommandResult(opened.envelope.id, "accepted");
            return body;
          }
          if (op === "send" || op === "task_send" || op === "task_cancel" || op === "task_retry" || op === "thread_settings") {
            replyCommandResult(opened.envelope.id, "accepted");
            return body;
          }
          if (op === "thread_runtime_switch") {
            if (body.model === "force-reject-model") {
              replyCommandResult(opened.envelope.id, "rejected", "stale");
              return body;
            }
            replyCommandResult(opened.envelope.id, "accepted");
            return body;
          }
          replyCommandResult(opened.envelope.id, "rejected", `unsupported_op:${String(op)}`);
          return body;
        }
      };

      // 6a. Signed approval with real `command_result` ack!
      const [receipt, openedApprove] = await Promise.all([
        webSession.approve(threadId, "itm_approval_1", "approve_once"),
        handleNextMachineCmd(),
      ]);
      expect(receipt.decision).toBe("approve_once");
      expect(openedApprove.op).toBe("approve");
      expect(openedApprove.request).toBe("req_live_001");
      expect(openedApprove.decision).toBe("approve_once");
      expect(openedApprove.scope).toBe("once");

      // 6b. Real Plan Review end-to-end:
      // - emit thread header (approval_required) + 3 waiting `plan_review` records
      // - verify rejection (`bind_mismatch`) throws AND does NOT change thread permissionMode
      // - verify decline sends `op: "approve"` + `decision: "decline"` + `feedback` AND does NOT change mode
      // - verify approve sends `op: "approve"` + `planHash` + `bind` + `planSteps` + `planDecisions` + `mode: "auto_edit"`,
      //   executes ONCE, and replay is rejected with `already_resolved` without a 2nd execution!
      const recHeader = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 3,
        prev: rec2.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_thread",
          kind: "thread",
          status: "completed",
          ts: Date.now(),
          data: { title: "Live Plan Thread", runtime: "claude", mode: "approval_required" },
        },
      });
      machineWs.send(recHeader.envelope);
      await machineWs.take("appended");

      const planHashRej = b64u(sha256(new TextEncoder().encode("1. Reject me")));
      const recPlanRej = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 4,
        prev: recHeader.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_plan_rej",
          kind: "plan_review",
          status: "waiting",
          ts: Date.now(),
          data: {
            request: "pln_live_rej",
            bind: "bad_bind_reject",
            planHash: planHashRej,
            markdown: "1. Reject me",
            modes: ["read_only", "approval_required", "auto_edit"],
            currentMode: "approval_required",
          },
        },
      });
      machineWs.send(recPlanRej.envelope);
      await machineWs.take("appended");

      const planHashDecl = b64u(sha256(new TextEncoder().encode("1. Use Redis")));
      const recPlanDecl = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 5,
        prev: recPlanRej.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_plan_decl",
          kind: "plan_review",
          status: "waiting",
          ts: Date.now(),
          data: {
            request: "pln_live_decl",
            bind: "bind_live_decl",
            planHash: planHashDecl,
            markdown: "1. Use Redis",
            modes: ["read_only", "approval_required", "auto_edit"],
            currentMode: "approval_required",
          },
        },
      });
      machineWs.send(recPlanDecl.envelope);
      await machineWs.take("appended");

      const planHashOk = b64u(sha256(new TextEncoder().encode("1. Add local LRU")));
      const recPlanOk = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 6,
        prev: recPlanDecl.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_plan_ok",
          kind: "plan_review",
          status: "waiting",
          ts: Date.now(),
          data: {
            request: "pln_live_ok",
            bind: "bind_live_ok",
            planHash: planHashOk,
            title: "LRU Cache Plan",
            markdown: "1. Add local LRU",
            modes: ["read_only", "approval_required", "auto_edit"],
            currentMode: "approval_required",
            decisions: [
              { id: "cache_backend", question: "Cache backend?", options: ["Local LRU", "Redis"], recommended: "Local LRU" },
            ],
          },
        },
      });
      machineWs.send(recPlanOk.envelope);
      await machineWs.take("appended");

      // The machine says what running the subtask again would do, and the client asks for exactly that.
      const retryAction = {
        v: 1, orchestrationVersion: 1, thread: threadId, task: "tsk_live_web_1", from: "tsk_live_web_1.a1",
        target: machineDevice.device, project: "prj_live", runtime: "codex", model: "gpt-5.5", modelSource: "default",
        workspace: "shared", base: null, returns: null, text: b64u(sha256(new TextEncoder().encode("Run cache eviction benchmark"))),
        attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
      };
      const recTask = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 7,
        prev: recPlanOk.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_task_live",
          kind: "task",
          status: "waiting",
          ts: Date.now(),
          data: {
            task: "tsk_live_web_1",
            attempt: "tsk_live_web_1.a1",
            target: machineDevice.device,
            runtime: "codex",
            mode: "auto_edit",
            state: "waiting_input",
            title: "Run cache eviction benchmark",
            retry: { used: 0, limit: 3, mode: "auto_edit", action: retryAction },
          },
        },
      });
      machineWs.send(recTask.envelope);
      await machineWs.take("appended");

      await waitUntil(
        () =>
          webSession.thread(threadId)?.summary.location.permissionMode === "approval_required"
          && webSession.subtasks().some(s => s.id === "tsk_live_web_1"),
        5_000,
        "plan_review and task records projected",
      );

      // Rejected plan -> throws AND mode stays approval_required!
      const rejPromise = webSession.reviewPlan(threadId, "itm_plan_rej", { start: true, mode: "auto_edit" });
      const [rejErr] = await Promise.all([
        rejPromise.then(() => null, e => e as Error),
        handleNextMachineCmd(),
      ]);
      expect(rejErr).not.toBeNull();
      expect(rejErr).toMatchObject({ code: "bind_mismatch", message: "这个请求的内容变了，没有执行。请让它重新发起。" });
      expect(webSession.thread(threadId)?.summary.location.permissionMode).toBe("approval_required");

      // Declined plan -> sends `op: "approve"` + `decision: "decline"` + `feedback`, NO `mode`, mode stays approval_required!
      const [_, declCmd] = await Promise.all([
        webSession.reviewPlan(threadId, "itm_plan_decl", { start: false, feedback: "Avoid Redis for now" }),
        handleNextMachineCmd(),
      ]);
      expect(declCmd).toMatchObject({
        op: "approve",
        thread: threadId,
        request: "pln_live_decl",
        bind: "bind_live_decl",
        planHash: planHashDecl,
        decision: "decline",
        scope: "once",
        feedback: "Avoid Redis for now",
      });
      expect(declCmd.mode).toBeUndefined();
      expect(webSession.thread(threadId)?.summary.location.permissionMode).toBe("approval_required");

      // Approved plan -> sends `op: "approve"` + edited `planSteps` + `planDecisions` + `mode: "auto_edit"`,
      // updates mode to auto_edit, executes ONCE; replay returns `already_resolved` and does NOT execute again!
      const [__, okCmd] = await Promise.all([
        webSession.reviewPlan(threadId, "itm_plan_ok", {
          start: true,
          mode: "auto_edit",
          steps: ["Implement bounded LRU", "Add hit/eviction tests"],
          decisions: { cache_backend: "Local LRU" },
        }),
        handleNextMachineCmd(),
      ]);
      expect(okCmd).toMatchObject({
        op: "approve",
        thread: threadId,
        request: "pln_live_ok",
        bind: "bind_live_ok",
        planHash: planHashOk,
        decision: "approve_once",
        scope: "once",
        mode: "auto_edit",
        planSteps: ["Implement bounded LRU", "Add hit/eviction tests"],
        planDecisions: { cache_backend: "Local LRU" },
      });
      expect(webSession.thread(threadId)?.summary.location.permissionMode).toBe("auto_edit");
      expect(planApproveExecutions).toBe(1);

      // Replay MUST be rejected with `already_resolved` and keep execution count == 1!
      const replayPromise = webSession.reviewPlan(threadId, "itm_plan_ok", {
        start: true,
        mode: "auto_edit",
        steps: ["Implement bounded LRU"],
      });
      const [replayErr] = await Promise.all([
        replayPromise.then(() => null, e => e as Error),
        handleNextMachineCmd(),
      ]);
      expect(replayErr).toMatchObject({ code: "already_resolved", message: "这个请求已经处理过了。" });
      expect(planApproveExecutions).toBe(1);

      // 6c. Live subtask controls: reply (`task_send`), cancel (`task_cancel`), retry (`task_retry`)!
      const [___, sendTaskCmd] = await Promise.all([
        webSession.replyToSubtask("tsk_live_web_1", "Benchmark 10k entries"),
        handleNextMachineCmd(),
      ]);
      expect(sendTaskCmd).toMatchObject({
        op: "task_send",
        taskId: "tsk_live_web_1",
        thread: threadId,
        text: "Benchmark 10k entries",
      });

      const [____, cancelTaskCmd] = await Promise.all([
        webSession.cancelSubtask("tsk_live_web_1"),
        handleNextMachineCmd(),
      ]);
      expect(cancelTaskCmd).toMatchObject({
        op: "task_cancel",
        thread: threadId,
        task: "tsk_live_web_1",
        attempt: "tsk_live_web_1.a1",
        origin: "user",
      });

      const [_____, retryTaskCmd] = await Promise.all([
        webSession.retrySubtask("tsk_live_web_1"),
        handleNextMachineCmd(),
      ]);
      expect(retryTaskCmd).toMatchObject({
        op: "task_retry",
        thread: threadId,
        task: "tsk_live_web_1",
        attempt: "tsk_live_web_1.a1",
        mode: "auto_edit",
        origin: "user",
        action: retryActionDigest(parseRetryAction(retryAction)),
      });

      // 6d. Auto thread creation (`thread_create` with project: null, mode: "auto_edit" + follow-up `send`)!
      const createPromise = webSession.createThread({
        machineId: machineDevice.device,
        workspaceMode: "scratch",
        runtimeId: "claude",
        permissionMode: "auto_edit",
        text: "Start auto scratch run",
      });
      const createCmd = await handleNextMachineCmd();
      const sendFollowupCmd = await handleNextMachineCmd();
      const createdThreadId = await createPromise;
      expect(createCmd).toMatchObject({
        op: "thread_create",
        thread: createdThreadId,
        project: null,
        runtime: "claude",
        mode: "auto_edit",
      });
      expect(sendFollowupCmd).toMatchObject({
        op: "send",
        thread: createdThreadId,
        delivery: "new",
        text: "Start auto scratch run",
      });

      // 6e. A machine that says nothing about Antigravity in `permissionCaps` runs it only with approval.
      const agyCreatePromise = webSession.createThread({
        machineId: machineDevice.device,
        workspaceMode: "scratch",
        runtimeId: "agy",
        permissionMode: "auto_edit",
        text: "Start agy profile thread",
      });
      const agyCreateCmd = await handleNextMachineCmd();
      const agyFollowupCmd = await handleNextMachineCmd();
      const agyThreadId = await agyCreatePromise;
      expect(agyCreateCmd).toMatchObject({
        op: "thread_create",
        thread: agyThreadId,
        project: null,
        runtime: "agy",
        mode: "approval_required",
        profile: "agy_native_default",
      });
      expect(agyFollowupCmd).toMatchObject({
        op: "send",
        thread: agyThreadId,
        delivery: "new",
        text: "Start agy profile thread",
      });
      expect(agyThreadId).toBeTruthy();
      expect(webSession.thread(agyThreadId)?.summary.location.permissionMode).toBe("approval_required");

      // 6f. Existing-thread ModelPicker: same-runtime uses `thread_settings`, cross-runtime uses
      //     `thread_runtime_switch` with verified `expectedRuntimeEpoch`, ZERO optimistic mutation on reject/accept!
      const recEpoch2 = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 8,
        prev: recTask.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_thread",
          kind: "thread",
          status: "completed",
          ts: Date.now(),
          data: {
            title: "Live Plan Thread",
            runtime: "claude",
            runtimeEpoch: 2,
            model: "claude-sonnet-4-6",
            mode: "auto_edit",
            machine: machineDevice.device,
          },
        },
      });
      machineWs.send(recEpoch2.envelope);
      await machineWs.take("appended");
      await waitUntil(
        () => webSession.thread(threadId)?.summary.runtimeEpoch === 2,
        5_000,
        "verified thread header epoch=2",
      );

      // Same-runtime (claude -> claude-opus-4-6) MUST send `thread_settings`
      const [, sameRtCmd] = await Promise.all([
        webSession.setThreadModel(threadId, {
          runtime: "Claude Code",
          runtimeId: "claude",
          model: "claude-opus-4-6",
          effort: "high",
          fast: false,
        }),
        handleNextMachineCmd(),
      ]);
      expect(sameRtCmd).toMatchObject({
        op: "thread_settings",
        thread: threadId,
        model: "claude-opus-4-6",
        effort: "high",
        fast: false,
      });

      // Rejected cross-runtime switch (claude -> codex) MUST send `thread_runtime_switch`, throw, and NEVER mutate state!
      const [switchRejErr, switchRejCmd] = await Promise.all([
        webSession
          .setThreadModel(threadId, {
            runtime: "Codex",
            runtimeId: "codex",
            model: "force-reject-model",
            effort: "high",
          })
          .then(() => null, e => e as Error),
        handleNextMachineCmd(),
      ]);
      expect(switchRejErr).not.toBeNull();
      expect((switchRejErr as { code?: string } | null)?.code).toBe("stale");
      expect(switchRejCmd).toMatchObject({
        op: "thread_runtime_switch",
        thread: threadId,
        expectedRuntimeEpoch: 2,
        runtime: "codex",
        model: "force-reject-model",
        effort: "high",
      });
      expect(webSession.thread(threadId)?.summary.location.runtimeId).toBe("claude");
      expect(webSession.thread(threadId)?.summary.runtimeEpoch).toBe(2);

      // Accepted cross-runtime switch (claude -> codex) sends `thread_runtime_switch` with epoch 2 and
      // waits for the canonical verified `"thread"` record before updating runtime & epoch!
      const [, switchOkCmd] = await Promise.all([
        webSession.setThreadModel(threadId, {
          runtime: "Codex",
          runtimeId: "codex",
          model: "gpt-5.3-codex",
          effort: "high",
          fast: true,
        }),
        handleNextMachineCmd(),
      ]);
      expect(switchOkCmd).toMatchObject({
        op: "thread_runtime_switch",
        thread: threadId,
        expectedRuntimeEpoch: 2,
        runtime: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
        fast: true,
      });
      // Before verified `"thread"` record arrives, runtime MUST NOT optimistically flip!
      expect(webSession.thread(threadId)?.summary.location.runtimeId).toBe("claude");
      expect(webSession.thread(threadId)?.summary.runtimeEpoch).toBe(2);

      // Machine publishes canonical switched `"thread"` record with runtime=codex, runtimeEpoch=3
      const recEpoch3 = buildRecord({
        thread: threadId,
        epoch: 0,
        seq: 9,
        prev: recEpoch2.hash,
        threadKey,
        writer: writerKeys,
        body: {
          item: "itm_thread",
          kind: "thread",
          status: "completed",
          ts: Date.now(),
          data: {
            title: "Live Plan Thread",
            runtime: "codex",
            runtimeEpoch: 3,
            model: "gpt-5.3-codex",
            effort: "high",
            fast: true,
            mode: "auto_edit",
            machine: machineDevice.device,
          },
        },
      });
      machineWs.send(recEpoch3.envelope);
      await machineWs.take("appended");
      await waitUntil(
        () =>
          webSession.thread(threadId)?.summary.location.runtimeId === "codex"
          && webSession.thread(threadId)?.summary.runtimeEpoch === 3,
        5_000,
        "verified switched thread header epoch=3",
      );

      // Switching codex -> agy uses verified epoch=3 AND passes `profile: "agy_native_default"`!
      const [, switchAgyCmd] = await Promise.all([
        webSession.setThreadModel(threadId, {
          runtime: "Antigravity",
          runtimeId: "agy",
          model: "gemini-2.5-pro",
        }),
        handleNextMachineCmd(),
      ]);
      expect(switchAgyCmd).toMatchObject({
        op: "thread_runtime_switch",
        thread: threadId,
        expectedRuntimeEpoch: 3,
        runtime: "agy",
        profile: "agy_native_default",
        model: "gemini-2.5-pro",
      });

      // Confirm broken legacy ops were NEVER emitted
      expect(seenCmds.some(c => c.op === "plan_review" || c.op === "subtask_reply")).toBe(false);

      // Outbox should be cleared after machine command_result acknowledgments
      const outboxDeadline = Date.now() + 1_500;
      while ((await localStore.pendingCommands()).length > 0 && Date.now() < outboxDeadline) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(await localStore.pendingCommands()).toHaveLength(0);

      // 6f. Offline send failure MUST NOT leave an unsent command in outbox or silently execute on reconnect!
      webSession.close();
      const offlineErr = await webSession
        .sendMessage(threadId, "This offline send must never silently replay on reconnect")
        .then(() => null, e => e as Error);
      expect(offlineErr).not.toBeNull();
      expect((offlineErr as { code?: string } | null)?.code).toBe("offline");
      expect(await localStore.pendingCommands()).toHaveLength(0);

      // Reconnect a fresh session backed by the SAME localStore -> ONLY the 6 read-only discovery
      // hydration list ops may arrive on the machine, and ZERO ghost write/mutating commands!
      const reconnected = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: keys.account,
        keyStore,
        localStore,
        allowInsecureLoopback: true,
        openSocket: url => new WebSocket(url, { headers: { Origin: webOrigin } } as unknown as string[]),
      });
      await reconnected.start();
      await waitUntil(() => reconnected.connection() === "connected", 5_000, "reconnected");
      const reconnectHydrationOps = await ackReadOnlyHydrationBatch();
      expect(reconnectHydrationOps.sort()).toEqual(EXPECTED_HYDRATION_OPS);
      await new Promise(r => setTimeout(r, 120));
      const strayReconnectCmds = machineWs.inbox
        .filter(m => m.t === "cmd")
        .map(m => openCommand(m, { list, me: machineDevice }).body);
      expect(strayReconnectCmds).toEqual([]);
      expect(await localStore.pendingCommands()).toHaveLength(0);
      reconnected.close();
      machineWs.close();
    } finally {
      relay.stop();
    }
  });
});
