import { describe, expect, test } from "bun:test";
import {
  addEntry,
  buildGrant,
  commitThreadKey,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  newKey,
  newThread,
} from "@bosun/identity";
import {
  b64u,
  buildRecord,
  genesisHash,
  type RecordBody,
} from "@bosun/protocol";
import {
  collectAuthoritativeFileDiffs,
  DesktopBridgeDataSource,
  MAX_DIFF_LINES_PER_FILE,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  parseRecordFileChanges,
  parseUnifiedDiffText,
  saveDeviceKeys,
  WebLiveSession,
  type BridgeSnapshotPayload,
} from "./index.ts";

async function createLiveHarness() {
  const { keys } = createAccount();
  const clientDev = createDevice("client");
  const machineDev = createDevice("machine");
  const genesis = genesisEntry(keys, joinRequest(clientDev, keys.account), Date.now());
  const list = DeviceList.verify([genesis], { account: keys.account });
  const addMach = addEntry(list, deviceSigner(clientDev), joinRequest(machineDev, keys.account), Date.now());
  list.append(addMach);

  const thr = newThread(keys.account, machineDev.device);
  const thrKeyMat = newKey(thr.thread);
  const thrCommit = commitThreadKey(thrKeyMat, thr, machineDev);
  const grantForClient = buildGrant(
    thrCommit,
    { id: clientDev.device, box: clientDev.box.publicKey },
    machineDev,
    list,
  );

  const writer = { deviceId: machineDev.device, signingSeed: machineDev.sign.seed };
  const threadKey = { id: thrKeyMat.key, key: thrKeyMat.secret };

  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, clientDev);
  const localStore = new MemoryLocalStore();

  let seq = 0;
  let prev = genesisHash();
  const allRecords: Array<{ seq: number; envelope: Record<string, unknown> }> = [];

  const seal = (body: RecordBody) => {
    seq += 1;
    const built = buildRecord({
      thread: thr.thread,
      epoch: 0,
      seq,
      prev,
      threadKey,
      writer,
      body,
    });
    prev = built.hash;
    const entry = { seq, envelope: built.envelope as unknown as Record<string, unknown> };
    allRecords.push(entry);
    return entry;
  };

  let activeSocket: MockRelaySocket | null = null;
  let socketCount = 0;

  class MockRelaySocket {
    readyState: number = WebSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    readonly index: number;

    constructor() {
      this.index = ++socketCount;
      activeSocket = this;
      queueMicrotask(() => {
        if (this.readyState === WebSocket.OPEN) this.onopen?.();
      });
    }

    push(payload: object) {
      if (this.readyState !== WebSocket.OPEN) return;
      this.onmessage?.({ data: JSON.stringify(payload) });
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.t === "hello") {
        this.push({
          v: 0,
          t: "challenge",
          nonce: b64u(new Uint8Array(32).fill(7)),
          relay: "ws://127.0.0.1:49998",
          at: Date.now(),
        });
      } else if (msg.t === "auth") {
        this.push({ v: 0, t: "welcome", threadDelete: false, online: [clientDev.device, machineDev.device] });
      } else if (msg.t === "devs") {
        this.push(genesis);
        this.push(addMach);
        this.push({ v: 0, t: "devs_end", more: false });
      } else if (msg.t === "grants") {
        this.push(grantForClient);
        this.push({ v: 0, t: "grants_end", more: false });
      } else if (msg.t === "discs") {
        this.push({ v: 0, t: "discs_end", more: false });
      } else if (msg.t === "sub" && msg.thread === thr.thread) {
        const after = typeof msg.after === "number" ? msg.after : 0;
        for (const rec of allRecords) {
          if (rec.seq > after) {
            this.push(rec.envelope);
          }
        }
        this.push({ v: 0, t: "sub_end", thread: thr.thread, more: false });
      }
    }

    disconnect(code = 1006, reason = "network_drop") {
      this.readyState = WebSocket.CLOSED;
      this.onclose?.({ code, reason });
    }

    close() {
      this.readyState = WebSocket.CLOSED;
    }
  }

  const createSession = () =>
    new WebLiveSession({
      relayUrl: "ws://127.0.0.1:49998/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      allowInsecureLoopback: true,
      openSocket: () => new MockRelaySocket() as unknown as WebSocket,
    });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(predicate()).toBe(true);
  };

  return {
    threadId: thr.thread,
    machineId: machineDev.device,
    localStore,
    seal,
    createSession,
    getSocket: () => activeSocket,
    pushLive: (rec: { envelope: Record<string, unknown> }) => activeSocket?.push(rec.envelope),
    waitUntil,
  };
}

describe("Bug 2: WebLiveSession authoritative run lifecycle (no premature running=false)", () => {
  test("stays running across completed assistant commentary, tool/file edits, retryable error, and approval wait until run terminal", async () => {
    const h = await createLiveHarness();
    const now = Date.now();

    // Thread header + active run start
    h.seal({
      item: "itm_thread",
      kind: "thread",
      status: "completed",
      ts: now,
      data: {
        title: "Codex smoke test",
        machine: h.machineId,
        runtime: "codex",
        runtimeEpoch: 0,
        mode: "auto_edit",
        project: { id: "prj_1", name: "bosun", path: "/Users/dev/project" },
      },
    });
    h.seal({
      item: "run_1",
      kind: "run",
      status: "running",
      ts: now + 1,
      run: "run_1",
      data: { trigger: "user", steerSemantics: "same_turn", startedAt: now + 1 },
    });

    const session = h.createSession();
    try {
      await session.start();
      await h.waitUntil(() => session.thread(h.threadId)?.summary.running === true);
      expect(session.thread(h.threadId)?.summary.badge).toBe("running");

      // 1. Intermediate completed assistant commentary mid-run -> MUST stay running === true!
      const commentary = h.seal({
        item: "codex:commentary_1",
        kind: "assistant_message",
        status: "completed",
        ts: now + 2,
        run: "run_1",
        data: { text: "I will create smoke.txt and verify it." },
      });
      h.pushLive(commentary);
      await h.waitUntil(() =>
        session.thread(h.threadId)?.items.some(i => i.id === "codex:commentary_1") === true,
      );
      expect(session.thread(h.threadId)?.summary.running).toBe(true);
      expect(session.thread(h.threadId)?.summary.badge).toBe("running");

      // 2. Retryable mid-run error notice -> MUST stay running === true!
      const retryErr = h.seal({
        item: "err_retry_1",
        kind: "error",
        status: "completed",
        ts: now + 3,
        run: "run_1",
        data: { message: "Temporary upstream hiccup, retrying...", willRetry: true },
      });
      h.pushLive(retryErr);
      await h.waitUntil(() => session.thread(h.threadId)?.items.some(i => i.id === "err_retry_1") === true);
      expect(session.thread(h.threadId)?.summary.running).toBe(true);

      // The status of the branch's pull request belongs to the thread and is not a message.
      const pullRequest = (snapshot: unknown, ts: number) => h.pushLive(h.seal({
        item: "itm_pr_snapshot", kind: "notice", status: "completed", ts,
        data: { code: "pr_snapshot", snapshot, syncError: null },
      }));
      const url = "https://github.com/acme/app/pull/7";
      pullRequest({ url, title: "Lock rows", state: "OPEN", checks: [{ state: "SUCCESS" }, { state: "FAILURE" }] }, now + 3);
      await h.waitUntil(() => session.thread(h.threadId)?.summary.pullRequest !== undefined);
      expect(session.thread(h.threadId)?.summary.pullRequest).toEqual({ repo: "acme/app", number: 7, url, title: "Lock rows", state: "checks_failed" });
      expect(session.thread(h.threadId)?.items.some(i => i.id === "itm_pr_snapshot")).toBe(false);
      pullRequest(null, now + 3);
      await h.waitUntil(() => session.thread(h.threadId)?.summary.pullRequest === undefined);

      // 3. File change + approval waiting -> running stays true while waiting badge surfaces!
      const fcRunning = h.seal({
        item: "codex:fc_1",
        kind: "file_change",
        status: "running",
        ts: now + 4,
        run: "run_1",
        data: {
          changes: [{ path: "/Users/dev/project/smoke.txt", kind: "add", diff: "hello\n" }],
        },
      });
      h.pushLive(fcRunning);
      const apprWaiting = h.seal({
        item: "apr_1",
        kind: "approval_request",
        status: "waiting",
        ts: now + 5,
        run: "run_1",
        data: {
          request: "apr_1",
          type: "file_change",
          actionKind: "create",
          bind: "bind_digest_1",
          changes: [{ path: "smoke.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+hello\n" }],
        },
      });
      h.pushLive(apprWaiting);
      await h.waitUntil(() => (session.thread(h.threadId)?.summary.waiting ?? []).includes("approval"));
      expect(session.thread(h.threadId)?.summary.running).toBe(true);
      expect(session.thread(h.threadId)?.summary.badge).toBe("waiting_approval");

      // 4. Approval resolves + file_change completes + final assistant completes -> still running until terminal run record!
      h.pushLive(h.seal({
        item: "apr_1",
        kind: "approval_request",
        status: "completed",
        ts: now + 6,
        run: "run_1",
        data: {
          request: "apr_1",
          type: "file_change",
          bind: "bind_digest_1",
          changes: [{ path: "smoke.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+hello\n" }],
        },
      }));
      h.pushLive(h.seal({
        item: "codex:fc_1",
        kind: "file_change",
        status: "completed",
        ts: now + 7,
        run: "run_1",
        data: {
          changes: [{ path: "/Users/dev/project/smoke.txt", kind: "add", diff: "hello\n" }],
        },
      }));
      h.pushLive(h.seal({
        item: "codex:fc_refused",
        kind: "file_change",
        status: "declined",
        ts: now + 7,
        run: "run_1",
        data: { changes: [{ path: "refused.txt", kind: "add", diff: "no\n" }] },
      }));
      h.pushLive(h.seal({
        item: "codex:final_1",
        kind: "assistant_message",
        status: "completed",
        ts: now + 8,
        run: "run_1",
        data: { text: "Done creating smoke.txt." },
      }));
      await h.waitUntil(() => session.thread(h.threadId)?.items.some(i => i.id === "codex:final_1") === true);
      const refused = session.thread(h.threadId)!.items.find(i => i.id === "codex:fc_refused");
      expect(refused?.kind === "tool_run" && refused.steps[0]!.status).toBe("declined");
      expect(session.thread(h.threadId)?.summary.running).toBe(true);

      // 5. Terminal run record arrives -> NOW running flips cleanly to false!
      h.pushLive(h.seal({
        item: "run_1",
        kind: "run",
        status: "completed",
        ts: now + 9,
        run: "run_1",
        data: { trigger: "user", steerSemantics: "same_turn", startedAt: now + 1, endedAt: now + 9 },
      }));
      await h.waitUntil(() => session.thread(h.threadId)?.summary.running === false);
      expect(session.thread(h.threadId)?.summary.running).toBe(false);
    } finally {
      session.close();
    }
  });

  test("reconnect and cold cache hydration restore authoritative running mid-run and clear it post-terminal", async () => {
    const h = await createLiveHarness();
    const now = Date.now();

    h.seal({
      item: "itm_thread",
      kind: "thread",
      status: "completed",
      ts: now,
      data: { title: "Reconnect lifecycle", machine: h.machineId, runtime: "codex", runtimeEpoch: 0 },
    });
    h.seal({
      item: "run_live",
      kind: "run",
      status: "running",
      ts: now + 1,
      run: "run_live",
      data: { trigger: "user", steerSemantics: "same_turn", startedAt: now + 1 },
    });
    h.seal({
      item: "codex:commentary",
      kind: "assistant_message",
      status: "completed",
      ts: now + 2,
      run: "run_live",
      data: { text: "Checking repository..." },
    });

    // Session 1 connects mid-run -> running === true
    const session1 = h.createSession();
    try {
      await session1.start();
      await h.waitUntil(() => session1.thread(h.threadId)?.summary.running === true);
      expect(session1.thread(h.threadId)?.summary.running).toBe(true);

      // Disconnect clears live spinner while offline (no ghost spinner)
      h.getSocket()?.disconnect();
      expect(session1.thread(h.threadId)?.summary.running).toBe(false);
    } finally {
      session1.close();
    }

    // Session 2 cold-rehydrates from IndexedDB/MemoryLocalStore while daemon is STILL mid-run ->
    // offline before connect is false, then connected catch-up restores running === true!
    const session2 = h.createSession();
    try {
      await session2.start();
      await h.waitUntil(() => session2.connection() === "connected" && session2.thread(h.threadId)?.summary.running === true);
      expect(session2.thread(h.threadId)?.summary.running).toBe(true);
    } finally {
      session2.close();
    }

    // Daemon completes the run while client is disconnected
    h.seal({
      item: "run_live",
      kind: "run",
      status: "interrupted",
      ts: now + 10,
      run: "run_live",
      data: { trigger: "user", steerSemantics: "same_turn", startedAt: now + 1, endedAt: now + 10 },
    });

    // Session 3 reconnects after terminal -> catch-up delivers terminal run -> running === false!
    const session3 = h.createSession();
    try {
      await session3.start();
      await h.waitUntil(() => session3.connection() === "connected");
      await new Promise(r => setTimeout(r, 40));
      expect(session3.thread(h.threadId)?.summary.running).toBe(false);
    } finally {
      session3.close();
    }
  });
});

describe("Bug 3: Unified diff & changedFiles mapping, deduplication, and stale-entry prevention", () => {
  test("parses Codex raw add content, Claude marker-only hunks, standard numbered hunks, and bounds oversized diffs safely", () => {
    // 1. Codex file_change add sends raw new-file content without @@ or + prefixes
    const codexAdd = parseRecordFileChanges(
      [{ path: "/Users/dev/project/smoke.txt", kind: "add", diff: "line 1\n<script>alert(1)</script>\n" }],
      { projectPath: "/Users/dev/project" },
    );
    expect(codexAdd).toHaveLength(1);
    expect(codexAdd[0]).toMatchObject({
      path: "smoke.txt",
      kind: "add",
      added: 2,
      removed: 0,
    });

    // Managed worktree paths normalize cleanly even when projectPath is omitted (itm_thread omits path for bound worktrees)
    const worktreeAdd = parseRecordFileChanges([
      { path: "/Users/dev/.bosun/worktrees/thr_01abc/smoke.txt", kind: "add", diff: "hello\n" },
    ]);
    expect(worktreeAdd).toHaveLength(1);
    expect(worktreeAdd[0]!.path).toBe("smoke.txt");
    expect(codexAdd[0]!.lines).toEqual([
      { type: "hunk", text: "@@ -0,0 +1,2 @@" },
      { type: "add", newLine: 1, text: "line 1" },
      { type: "add", newLine: 2, text: "<script>alert(1)</script>" },
    ]);

    // 2. Claude file_change sends --- / +++ headers + marker-only @@
    const claudeEdit = parseRecordFileChanges(
      [{
        path: "src/app.ts",
        kind: "update",
        diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@\n-const x = 1;\n+const x = 2;\n+const y = 3;\n",
      }],
    );
    expect(claudeEdit).toHaveLength(1);
    expect(claudeEdit[0]).toMatchObject({ path: "src/app.ts", kind: "update", added: 2, removed: 1 });
    expect(claudeEdit[0]!.lines.some(l => l.text.startsWith("--- ") || l.text.startsWith("+++ "))).toBe(false);

    // 3. Standard numbered unified diff preserves oldLine and newLine accurately
    const numbered = parseUnifiedDiffText(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10,3 +10,3 @@\n keep\n-old\n+new\n tail\n",
      "update",
    );
    expect(numbered.added).toBe(1);
    expect(numbered.removed).toBe(1);
    expect(numbered.lines).toEqual([
      { type: "hunk", text: "@@ -10,3 +10,3 @@" },
      { type: "context", oldLine: 10, newLine: 10, text: "keep" },
      { type: "del", oldLine: 11, text: "old" },
      { type: "add", newLine: 11, text: "new" },
      { type: "context", oldLine: 12, newLine: 12, text: "tail" },
    ]);

    // 4. Oversized diff is bounded cleanly without unbounded memory/DOM growth
    const huge = Array.from({ length: MAX_DIFF_LINES_PER_FILE + 250 }, (_, i) => `row-${i}`).join("\n");
    const bounded = parseUnifiedDiffText(huge, "add");
    expect(bounded.truncated).toBe(true);
    expect(bounded.lines.length).toBeLessThanOrEqual(MAX_DIFF_LINES_PER_FILE + 2);
    expect(bounded.lines.at(-1)?.type).toBe("hunk");
    expect(bounded.lines.at(-1)?.text).toContain("truncated");
  });

  test("WebLiveSession maps approval_request and file_change diffs, deduplicates across edits & reconnect, and drops declined/stale approvals", async () => {
    const h = await createLiveHarness();
    const now = Date.now();

    h.seal({
      item: "itm_thread",
      kind: "thread",
      status: "completed",
      ts: now,
      data: {
        title: "Diff mapping",
        machine: h.machineId,
        runtime: "codex",
        runtimeEpoch: 0,
        project: { id: "prj_1", name: "bosun", path: "/Users/dev/project" },
      },
    });

    // Pending approval_request with real Codex file_change.data.changes payload
    h.seal({
      item: "apr_create",
      kind: "approval_request",
      status: "waiting",
      ts: now + 1,
      data: {
        request: "apr_create",
        type: "file_change",
        actionKind: "create",
        bind: "bind_create",
        cwd: ".",
        changes: [
          {
            path: "smoke.txt",
            kind: "add",
            additions: 2,
            deletions: 0,
            diff: "@@ -0,0 +1,2 @@\n+hello\n+world\n",
          },
        ],
      },
    });

    const session = h.createSession();
    try {
      await session.start();
      await h.waitUntil(() => (session.thread(h.threadId)?.fileDiffs?.length ?? 0) === 1);

      // Approval card has structured diffs and readable command title
      const snap1 = session.thread(h.threadId)!;
      const approvalItem = snap1.items.find(i => i.kind === "approval" && i.id === "apr_create");
      expect(approvalItem?.kind).toBe("approval");
      if (approvalItem?.kind === "approval") {
        expect(approvalItem.command).toBe("新建 smoke.txt");
        expect(approvalItem.diffs).toHaveLength(1);
        expect(approvalItem.diffs![0]).toMatchObject({ path: "smoke.txt", kind: "add", added: 2, removed: 0 });
      }
      expect(snap1.changedFiles).toEqual(["smoke.txt"]);
      expect(snap1.fileDiffs).toHaveLength(1);

      // Approval approved + applied file_change with absolute path -> deduplicated to 1 entry!
      h.pushLive(h.seal({
        item: "apr_create",
        kind: "approval_request",
        status: "completed",
        ts: now + 2,
        data: {
          request: "apr_create",
          type: "file_change",
          bind: "bind_create",
          changes: [{ path: "smoke.txt", kind: "add", additions: 2, deletions: 0, diff: "@@ -0,0 +1,2 @@\n+hello\n+world\n" }],
        },
      }));
      h.pushLive(h.seal({
        item: "codex:fc_1",
        kind: "file_change",
        status: "completed",
        ts: now + 3,
        data: {
          changes: [{ path: "/Users/dev/project/smoke.txt", kind: "add", diff: "hello\nworld\n" }],
        },
      }));
      await h.waitUntil(() => session.thread(h.threadId)?.items.some(i => i.id === "codex:fc_1") === true);
      expect(session.thread(h.threadId)?.changedFiles).toEqual(["smoke.txt"]);
      expect(session.thread(h.threadId)?.fileDiffs).toHaveLength(1);

      // Second edit touches the SAME file smoke.txt -> latest diff replaces earlier one (still 1 row!)
      h.pushLive(h.seal({
        item: "codex:fc_2",
        kind: "file_change",
        status: "completed",
        ts: now + 4,
        data: {
          changes: [{
            path: "/Users/dev/project/smoke.txt",
            kind: "update",
            diff: "@@ -1,2 +1,2 @@\n hello\n-world\n+bosun\n",
          }],
        },
      }));
      await h.waitUntil(() => session.thread(h.threadId)?.fileDiffs?.[0]?.kind === "update");
      expect(session.thread(h.threadId)?.changedFiles).toEqual(["smoke.txt"]);
      expect(session.thread(h.threadId)?.fileDiffs).toHaveLength(1);
      expect(session.thread(h.threadId)?.fileDiffs?.[0]).toMatchObject({
        path: "smoke.txt",
        kind: "update",
        added: 1,
        removed: 1,
      });

      // A proposed edit to secret.txt that is DECLINED must NOT linger in changedFiles or fileDiffs!
      h.pushLive(h.seal({
        item: "apr_declined",
        kind: "approval_request",
        status: "waiting",
        ts: now + 5,
        data: {
          request: "apr_declined",
          type: "file_change",
          bind: "bind_dec",
          changes: [{ path: "secret.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+nope\n" }],
        },
      }));
      await h.waitUntil(() => (session.thread(h.threadId)?.changedFiles ?? []).includes("secret.txt"));

      h.pushLive(h.seal({
        item: "apr_declined",
        kind: "approval_request",
        status: "declined",
        ts: now + 6,
        data: {
          request: "apr_declined",
          type: "file_change",
          bind: "bind_dec",
          changes: [{ path: "secret.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+nope\n" }],
        },
      }));
      await h.waitUntil(() => !(session.thread(h.threadId)?.changedFiles ?? []).includes("secret.txt"));
      expect(session.thread(h.threadId)?.changedFiles).toEqual(["smoke.txt"]);
      expect(session.thread(h.threadId)?.fileDiffs?.map(d => d.path)).toEqual(["smoke.txt"]);
    } finally {
      session.close();
    }

    // Cold rehydration from persisted records produces deduplicated items, fileDiffs, and changedFiles (no duplicates!)
    const sessionRehydrated = h.createSession();
    try {
      await sessionRehydrated.start();
      await h.waitUntil(() => sessionRehydrated.connection() === "connected");
      const snap = sessionRehydrated.thread(h.threadId)!;
      expect(snap.changedFiles).toEqual(["smoke.txt"]);
      expect(snap.fileDiffs).toHaveLength(1);
      expect(snap.fileDiffs![0]).toMatchObject({ path: "smoke.txt", kind: "update", added: 1, removed: 1 });
      // Verify item IDs in timeline are unique (no duplicates across multi-version cache replay)
      const ids = snap.items.map(i => i.id);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      sessionRehydrated.close();
    }
  });

  test("an approval names the execution profile its card asks for", async () => {
    const h = await createLiveHarness();
    const now = Date.now();
    h.seal({ item: "itm_thread", kind: "thread", status: "completed", ts: now,
      data: { title: "Subtasks", machine: h.machineId, runtime: "claude", runtimeEpoch: 0 } });
    for (const [request, profile] of [["apr_profile", "agy_native_default"], ["apr_plain", undefined]] as const) {
      h.seal({ item: request, kind: "approval_request", status: "waiting", ts: now + 1,
        data: { request, type: "tool", bind: `bind_${request}`, ...(profile ? { profile } : {}) } });
    }
    const session = h.createSession();
    try {
      await session.start();
      await h.waitUntil(() => session.thread(h.threadId)?.items.some(i => i.id === "apr_plain") === true);
      const sent: Record<string, unknown>[] = [];
      Object.assign(session, {
        signDispatchAndAwaitAck: async (_writer: string, body: Record<string, unknown>) => {
          sent.push(body);
          return { envelope: { sig: "signature" } };
        },
      });
      await session.approve(h.threadId, "apr_profile", "approve_once");
      await session.approve(h.threadId, "apr_plain", "approve_once");
      expect(sent[0]).toMatchObject({ op: "approve", request: "apr_profile", bind: "bind_apr_profile", profile: "agy_native_default" });
      expect(sent[1]).not.toHaveProperty("profile");
    } finally {
      session.close();
    }
  });

  test("DesktopBridgeDataSource preserves structured file_edit and approval_request diffs without duplicates or stale declined entries", () => {
    const payload: BridgeSnapshotPayload = {
      state: {
        connectionState: "connected",
        authState: { kind: "signed_in", accountId: "acc_1", email: "dev@bosun.test" },
        machines: [
          {
            id: "mac_1",
            name: "Mac",
            platform: "macOS",
            online: true,
            isLocal: true,
            lastSeenMs: 1_000,
            runtimes: [],
          },
          {
            id: "linux_2",
            name: "Remote Box",
            platform: "Linux",
            online: true,
            isLocal: false,
            lastSeenMs: 1_000,
            runtimes: [],
          },
        ],
        projects: [{ id: "prj_1", machineId: "mac_1", name: "bosun", path: "/Users/dev/project", branch: "main" }],
        threads: [],
        attention: [],
        subtasks: [],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 1, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {
        thr_desk: {
          summary: {
            id: "thr_desk",
            title: "Desktop diff test",
            machineId: "mac_1",
            machineName: "Mac",
            projectId: "prj_1",
            projectName: "bosun",
            runtime: "codex",
            model: "gpt-5",
            permissionMode: "auto_edit",
            workspaceMode: "main",
            branch: "main",
            badge: null,
            unreadCount: 0,
            pendingAttentionCount: 1,
            pinned: false,
            archived: false,
            preview: "",
            updatedAtMs: 1_000,
          },
          isRunning: true,
          queuedMessages: [],
          changedFiles: ["/Users/dev/project/smoke.txt"],
          timeline: [
            {
              kind: "file_edit",
              id: "fe_1",
              path: "/Users/dev/project/smoke.txt",
              file_kind: "add",
              kind_raw: "add",
              diff: "--- /dev/null\n+++ b/smoke.txt\n@@ -0,0 +1,2 @@\n+alpha\n+beta\n",
              additions: 2,
              deletions: 0,
              ts_ms: 1_001,
            },
            {
              kind: "file_edit",
              id: "fe_2",
              path: "smoke.txt",
              diff: "@@ -1,2 +1,2 @@\n alpha\n-beta\n+gamma\n",
              additions: 1,
              deletions: 1,
              ts_ms: 1_002,
            },
            {
              kind: "file_edit",
              id: "fe_refused",
              path: "refused.txt",
              diff: "@@ -0,0 +1,1 @@\n+no\n",
              status: "declined",
              ts_ms: 1_002,
            },
            {
              kind: "approval_request",
              id: "apr_pending",
              request_id: "apr_pending",
              type: "file_change",
              status: "pending",
              reason: "Needs review",
              changes: [
                { path: "src/config.ts", kind: "update", additions: 1, deletions: 1, diff: "@@ -5,1 +5,1 @@\n-a\n+b\n" },
              ],
              ts_ms: 1_003,
            },
            {
              kind: "approval_request",
              id: "apr_denied",
              request_id: "apr_denied",
              type: "file_change",
              status: "denied",
              changes: [
                { path: ".env", kind: "update", additions: 1, deletions: 0, diff: "@@ -1,0 +1,1 @@\n+SECRET=1\n" },
              ],
              ts_ms: 1_004,
            },
          ],
        },
      },
    };

    const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:4100", token: "tok", client: "bosun-desktop" }, payload);
    try {
      const machines = bridge.machines();
      expect(machines.find(m => m.id === "mac_1")?.isLocal).toBe(true);
      expect(machines.find(m => m.id === "linux_2")?.isLocal).toBe(false);

      const snap = bridge.thread("thr_desk")!;
      expect(snap.changedFiles).toEqual(["smoke.txt", "src/config.ts"]);
      expect(snap.fileDiffs).toHaveLength(2);
      expect(snap.fileDiffs![0]).toMatchObject({ path: "smoke.txt", added: 1, removed: 1 });
      expect(snap.fileDiffs![1]).toMatchObject({ path: "src/config.ts", added: 1, removed: 1 });
      // Denied approval diff (.env) is preserved on its card for auditability, NEVER leaks into fileDiffs/changedFiles!
      expect(snap.fileDiffs!.some(d => d.path === ".env")).toBe(false);
      const refused = snap.items.find(i => i.id === "fe_refused");
      expect(refused?.kind === "tool_run" && refused.steps[0]!.status).toBe("declined");
      const pendingCard = snap.items.find(i => i.kind === "approval" && i.id === "apr_pending");
      expect(pendingCard?.kind === "approval" ? pendingCard.diffs?.[0]?.path : undefined).toBe("src/config.ts");
      expect(pendingCard?.kind === "approval" ? pendingCard.command : "").toBe("编辑 src/config.ts");

      // Double-check collectAuthoritativeFileDiffs matches snapshot directly
      const collected = collectAuthoritativeFileDiffs(snap.items);
      expect(collected.changedFiles).toEqual(["smoke.txt", "src/config.ts"]);
    } finally {
      bridge.close();
    }
  });
});

describe("records of a project", () => {
  test("reads the shared context, the owner, the result and the task cards, live and after a restart", async () => {
    const h = await createLiveHarness();
    const ts = Date.now();
    h.seal({
      item: "itm_thread",
      kind: "thread",
      status: "completed",
      ts,
      data: { title: "主对话", machine: h.machineId, runtime: "claude", runtimeEpoch: 0, mode: "auto_edit", project: null, role: "project", home: "thr_home" },
    });
    const context = (rev: number, goal: string) => ({
      item: "itm_context",
      kind: "project_context" as const,
      status: "completed" as const,
      ts: ts + rev,
      data: { rev, goal, rules: "先写测试", decisions: [{ id: "dec_1", text: "用 Redis", ts }, { id: "broken" }] },
    });
    h.seal(context(1, "旧目标"));
    h.seal({
      item: "itm_task",
      kind: "task",
      status: "completed",
      ts: ts + 3,
      data: {
        task: "tsk_1",
        title: "压测",
        state: "completed",
        target: { machine: h.machineId, runtime: "claude", project: null },
        result: { summary: "P95 是 180 毫秒" },
      },
    });
    h.seal({
      item: "itm_task_2",
      kind: "task",
      status: "waiting",
      ts: ts + 4,
      data: { task: "tsk_2", title: "上线", state: "waiting", target: { machine: h.machineId, runtime: "codex" }, pending: { question: "现在上线吗？" } },
    });

    const check = (session: ReturnType<typeof h.createSession>, goal: string) => {
      const { summary, items } = session.thread(h.threadId)!;
      expect(summary).toMatchObject({ role: "project", homeThreadId: "thr_home" });
      expect(summary.projectContext).toMatchObject({ goal, rules: "先写测试", decisions: [{ id: "dec_1", text: "用 Redis" }] });
      const [done, waiting] = items.filter(i => i.kind === "subtask");
      expect(done).toMatchObject({ machineId: h.machineId, runtime: "Claude Code", resultSummary: "P95 是 180 毫秒" });
      expect(waiting).toMatchObject({ runtime: "Codex", summary: "", pendingPrompt: "现在上线吗？" });
    };

    const session = h.createSession();
    try {
      await session.start();
      await h.waitUntil(() => (session.thread(h.threadId)?.items.filter(i => i.kind === "subtask").length ?? 0) === 2);
      check(session, "旧目标");

      h.pushLive(h.seal(context(2, "新目标")));
      h.pushLive(h.seal({ item: "itm_result", kind: "thread_result", status: "completed", ts: ts + 5, data: { summary: "已上线" } }));
      await h.waitUntil(() => session.thread(h.threadId)?.summary.result?.summary === "已上线");
      check(session, "新目标");

      // The automatic cleanup of an old worktree does not make its thread recent.
      h.pushLive(h.seal({ item: "itm_worktree_cleaned", kind: "notice", status: "completed", ts: ts + 9_000, data: { code: "worktree_cleaned", workspace: h.threadId, freedBytes: 1 } }));
      await h.waitUntil(() => session.thread(h.threadId)?.items.some(i => i.id === "itm_worktree_cleaned") ?? false);
      expect(session.thread(h.threadId)!.summary.updatedAt).toBe(ts + 5);
    } finally {
      session.close();
    }

    const restored = h.createSession();
    try {
      await restored.start();
      await h.waitUntil(() => restored.thread(h.threadId)?.summary.result?.summary === "已上线");
      check(restored, "新目标");
    } finally {
      restored.close();
    }
  });
});

test("a subtask card names its machine as soon as the machine is known", async () => {
  const h = await createLiveHarness();
  const ts = Date.now();
  h.seal({ item: "itm_thread", kind: "thread", status: "completed", ts, data: { title: "主线程", machine: h.machineId, runtime: "claude", mode: "auto_edit", project: null } });
  h.seal({
    item: "ap", kind: "approval_request", status: "waiting", ts: ts + 1,
    data: {
      request: "req", bind: "b", type: "tool", scope: ["once"], reason: "x",
      action: { server: "bosun", name: "spawn_task", input: { target: h.machineId, runtime: "agy", text: "看一下" } },
    },
  });
  const session = h.createSession();
  try {
    await session.start();
    const card = () => session.thread(h.threadId)?.items.find(i => i.id === "ap");
    await h.waitUntil(() => card() !== undefined);
    expect(card()).toMatchObject({ onceOnly: true, tasks: [{ text: "看一下", where: ["未知机器", "Antigravity"] }] });
    // What a discovery record of the machine does.
    const inner = session as unknown as { machinesMap: Map<string, object>; renameMachineInThreads(id: string, previous: string, next: string): void };
    inner.machinesMap.set(h.machineId, { id: h.machineId, name: "书房 Mac" });
    inner.renameMachineInThreads(h.machineId, h.machineId, "书房 Mac");
    expect(card()).toMatchObject({ reason: "x", tasks: [{ where: ["书房 Mac", "Antigravity"] }] });
  } finally {
    session.close();
  }
});

test("what an agent wrote keeps its name after the thread switches to another one, live and after a restart", async () => {
  const h = await createLiveHarness();
  const ts = Date.now();
  const header = (runtime: string, runtimeEpoch: number): RecordBody => ({
    item: "itm_thread", kind: "thread", status: "completed", ts: ts + runtimeEpoch * 10,
    data: { title: "主线程", machine: h.machineId, runtime, runtimeEpoch, mode: "auto_edit", project: null },
  });
  const turn = (run: string, runtime: string, at: number): RecordBody[] => [
    { item: run, kind: "run", run, status: "completed", ts: ts + at, data: { runtime } },
    { item: `ans_${run}`, kind: "assistant_message", run, status: "completed", ts: ts + at + 1, data: { markdown: runtime } },
    {
      item: `ask_${run}`, kind: "question", run, status: "completed", ts: ts + at + 2,
      data: { request: `ask_${run}`, questions: [{ id: "q", question: "继续？", options: [{ label: "是" }] }] },
    },
  ];
  h.seal(header("claude", 0));
  for (const body of turn("run_1", "claude", 1)) h.seal(body);
  const names = (session: ReturnType<typeof h.createSession>) =>
    Object.fromEntries((session.thread(h.threadId)?.items ?? []).flatMap(i => (i.kind === "assistant" || i.kind === "question" ? [[i.id, i.runtime]] : [])));
  const check = async (session: ReturnType<typeof h.createSession>) => {
    await h.waitUntil(() => "ask_run_2" in names(session));
    expect(session.thread(h.threadId)!.summary.location.runtime).toBe("Codex");
    expect(names(session)).toEqual({ ans_run_1: "Claude Code", ask_run_1: "Claude Code", ans_run_2: "Codex", ask_run_2: "Codex" });
  };

  const session = h.createSession();
  try {
    await session.start();
    await h.waitUntil(() => "ask_run_1" in names(session));
    h.pushLive(h.seal(header("codex", 1)));
    for (const body of turn("run_2", "codex", 11)) h.pushLive(h.seal(body));
    await check(session);
  } finally {
    session.close();
  }
  const restored = h.createSession();
  try {
    await restored.start();
    await check(restored);
  } finally {
    restored.close();
  }
});

test("a task that never ran says so in the user's language, from its state and not from the text for the agent", async () => {
  const h = await createLiveHarness();
  const ts = Date.now();
  h.seal({
    item: "itm_thread", kind: "thread", status: "completed", ts,
    data: { title: "主线程", machine: h.machineId, runtime: "codex", runtimeEpoch: 0, mode: "auto_edit", project: null, task: "tsk_own", attempt: "tsk_own.a1" },
  });
  const cards: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ state: "declined", now: "The user declined the task." }, { state: "declined", summary: "这个任务被拒绝了，没有运行。" }],
    [
      { state: "not_started", reason: "expired", now: "The task was not started (expired)." },
      { state: "not_started", summary: "等待太久，任务已经过期，没有运行。" },
    ],
    [{ state: "not_started", reason: "odd_code", now: "The task was not started (odd_code)." }, { state: "not_started", summary: "任务没有启动。" }],
  ];
  cards.forEach(([{ now, ...data }], i) => h.seal({
    item: `itm_task_${i}`, kind: "task", status: "failed", ts: ts + i + 1,
    data: { task: `tsk_${i}`, title: "压测", target: { machine: h.machineId, runtime: "codex" }, now, summary: now, result: { summary: now }, ...data },
  }));
  const session = h.createSession();
  try {
    await session.start();
    const items = () => session.thread(h.threadId)?.items.filter(i => i.kind === "subtask") ?? [];
    await h.waitUntil(() => items().length === cards.length);
    items().forEach((item, i) => {
      expect(item).toMatchObject(cards[i]![1]);
      expect(JSON.stringify(item)).not.toContain("The ");
    });
    // Its machine offers no further attempt for any of them.
    expect(items().some(item => item.kind === "subtask" && item.canRetry !== false && item.state === "not_started")).toBe(false);
    expect(items()[0]).not.toHaveProperty("canRetry");
    // A task that no thread asked for is listed like any thread.
    expect(session.threads().find(t => t.id === h.threadId)).toMatchObject({ taskId: "tsk_own" });
    expect(session.threads().find(t => t.id === h.threadId)!.parentThreadId).toBeUndefined();
  } finally {
    session.close();
  }
});

describe("answering a request to start subtasks", () => {
  test("names the native profile that the machine asked about", async () => {
    const h = await createLiveHarness();
    const now = Date.now();
    h.seal({
      item: "itm_thread", kind: "thread", status: "completed", ts: now,
      data: { title: "Split", machine: h.machineId, runtime: "claude", mode: "approval_required", project: null },
    });
    const card = (request: string, profile?: string) => h.seal({
      item: request, kind: "approval_request", status: "waiting", ts: now + 1,
      data: { request, type: "tool", bind: `bind_${request}`, ...(profile ? { profile } : {}), action: { tool: "spawn_tasks", input: {} } },
    });
    card("apr_agy", "agy_native_default");
    card("apr_codex");
    const session = h.createSession();
    const sent: Record<string, unknown>[] = [];
    Object.assign(session, {
      signDispatchAndAwaitAck: async (_: string, body: Record<string, unknown>) => {
        sent.push(body);
        return { envelope: { sig: "s".repeat(20) } };
      },
    });
    try {
      await session.start();
      await h.waitUntil(() => session.thread(h.threadId)?.items.filter(i => i.kind === "approval").length === 2);
      await session.approve(h.threadId, "apr_agy", "approve_once");
      await session.approve(h.threadId, "apr_codex", "approve_once");
      expect(sent.map(b => [b.request, b.bind, b.profile])).toEqual([
        ["apr_agy", "bind_apr_agy", "agy_native_default"],
        ["apr_codex", "bind_apr_codex", undefined],
      ]);
    } finally {
      session.close();
    }
  });
});
