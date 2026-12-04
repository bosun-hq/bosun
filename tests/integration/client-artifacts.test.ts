import { describe, expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { b64u, type RecordBody } from "@bosun/protocol";
import {
  allowsArtifactNavigation,
  ArtifactBridge,
  ArtifactReplyRateLimiter,
  buildArtifactThemeCss,
  collectThreadArtifacts,
  formatArtifactBytes,
  MAX_STORAGE_AREA_BYTES,
  projectArtifactRecord,
  verifyArtifactPlaintext,
  type ArtifactReplyStatus,
  type ArtifactStorageStore,
} from "../../apps/client/src/data/artifacts";
import { searchable, timelineItem } from "../../apps/client/src/data/record-view";
import type { ArtifactItem, TimelineRecord } from "../../apps/client/src/data/types";

const b32 = (fill: number) => b64u(new Uint8Array(32).fill(fill));
const ART_ID = "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A";

function activeArtifactItem(overrides: Partial<ArtifactItem> = {}): ArtifactItem {
  return {
    kind: "artifact",
    id: ART_ID,
    artifact: ART_ID,
    version: 2,
    state: "active",
    title: "Callback Investigation",
    artifactKind: "site",
    entry: "index.html",
    files: 4,
    bytes: 12_345,
    sha256: b32(1),
    blob: b32(2),
    fileKey: b32(3),
    replies: true,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("client Artifacts projection and helpers", () => {
  test("projects active and deleted artifact records, user_message.via, and search text", () => {
    const activeBody: RecordBody = {
      item: ART_ID,
      kind: "artifact",
      ts: 1000,
      status: "completed",
      data: {
        artifact: ART_ID,
        version: 2,
        state: "active",
        title: "Latency Dashboard",
        artifactKind: "site",
        entry: "index.html",
        files: 5,
        bytes: 8192,
        sha256: b32(1),
        blob: b32(2),
        fileKey: b32(3),
        replies: true,
        updatedAt: 1000,
      },
    };
    const item = timelineItem(activeBody);
    expect(item).toMatchObject({
      kind: "artifact",
      artifact: ART_ID,
      version: 2,
      state: "active",
      title: "Latency Dashboard",
      artifactKind: "site",
      files: 5,
      replies: true,
    });
    expect(searchable(activeBody)).toBe("Latency Dashboard");

    const deletedBody: RecordBody = {
      item: ART_ID,
      kind: "artifact",
      ts: 2000,
      status: "cancelled",
      data: {
        artifact: ART_ID,
        version: 2,
        state: "deleted",
        title: "Latency Dashboard",
        artifactKind: "site",
        deletedBy: "dev_mac_1",
        updatedAt: 2000,
      },
    };
    const delItem = projectArtifactRecord(deletedBody);
    expect(delItem?.state).toBe("deleted");
    expect(delItem?.replies).toBe(false);
    expect(searchable(deletedBody)).toBe("");

    // user_message.via preserved on timeline projection
    const userMsg: RecordBody = {
      item: "msg_1",
      kind: "user_message",
      ts: 3000,
      status: "completed",
      data: {
        text: "[artifact reply] ...",
        origin: "user",
        from: "dev_mac_1",
        delivery: "new",
        via: { kind: "artifact", artifact: ART_ID, version: 2 },
      },
    };
    const projectedUser = timelineItem(userMsg);
    expect(projectedUser?.kind).toBe("user");
    if (projectedUser?.kind === "user") {
      expect(projectedUser.via).toEqual({ kind: "artifact", artifact: ART_ID, version: 2 });
    }

    // collectThreadArtifacts folds by id and excludes deleted
    const rows: TimelineRecord[] = [
      { threadId: "thr_1", position: { epoch: 0, seq: 1 }, seq: 1, item: activeArtifactItem({ artifact: "art_a", id: "art_a", version: 1, updatedAt: 10 }) },
      { threadId: "thr_1", position: { epoch: 0, seq: 2 }, seq: 2, item: activeArtifactItem({ artifact: "art_a", id: "art_a", version: 2, updatedAt: 20, title: "Updated A" }) },
      { threadId: "thr_1", position: { epoch: 0, seq: 3 }, seq: 3, item: activeArtifactItem({ artifact: "art_b", id: "art_b", state: "deleted", updatedAt: 30 }) },
    ];
    const active = collectThreadArtifacts(rows);
    expect(active).toHaveLength(1);
    expect(active[0]?.title).toBe("Updated A");
  });

  test("verifies plaintext SHA-256, navigation guard, byte formatting, and theme CSS", () => {
    const payload = new TextEncoder().encode("<h1>Verified</h1>");
    const expected = b64u(sha256(payload));
    expect(verifyArtifactPlaintext(payload, expected)).toBe(true);
    expect(verifyArtifactPlaintext(new TextEncoder().encode("<h1>Tampered</h1>"), expected)).toBe(false);

    expect(allowsArtifactNavigation("http://127.0.0.1:45123/s/tok/shell", "http://127.0.0.1:45123")).toBe(true);
    expect(allowsArtifactNavigation("about:blank", "http://127.0.0.1:45123")).toBe(true);
    expect(allowsArtifactNavigation("https://evil.example/", "http://127.0.0.1:45123")).toBe(false);
    expect(allowsArtifactNavigation("http://127.0.0.1:9999/", "http://127.0.0.1:45123")).toBe(false);

    expect(formatArtifactBytes(512)).toBe("512 B");
    expect(formatArtifactBytes(2048)).toBe("2.0 KB");
    expect(formatArtifactBytes(3 * 1024 * 1024)).toBe("3.0 MB");

    const css = buildArtifactThemeCss(
      {
        background: "#141414",
        surface: "#1c1c1c",
        border: "#2e2e2e",
        textTitle: "#fafafa",
        textBody: "#e5e5e5",
        textSubtitle: "#a3a3a3",
        textDescription: "#737373",
        primary: "#60a5fa",
        success: "#34d399",
        warning: "#fbbf24",
        danger: "#f87171",
        info: "#38bdf8",
      },
      true,
    );
    expect(css).toContain("color-scheme:dark;");
    expect(css).toContain("--surface:#1c1c1c;");
  });
});

describe("ArtifactReplyRateLimiter and ArtifactBridge", () => {
  test("enforces 1 in-flight and 5 replies per 60s sliding window", () => {
    const rl = new ArtifactReplyRateLimiter(5, 60_000);
    const l1 = rl.tryAcquire(1_000);
    expect(l1.ok).toBe(true);
    // Second concurrent call while first is in-flight -> busy
    expect(rl.tryAcquire(1_100)).toEqual({ ok: false, reason: "busy" });
    if (l1.ok) l1.release();

    // 4 more within window succeed (total 5)
    for (let i = 2; i <= 5; i++) {
      const lease = rl.tryAcquire(i * 1_000);
      expect(lease.ok).toBe(true);
      if (lease.ok) lease.release();
    }
    // 6th within 60s -> rate_limited
    expect(rl.tryAcquire(59_000)).toEqual({ ok: false, reason: "rate_limited" });
    // After oldest (t=1000) ages out at t=61001 -> allowed again
    const afterWindow = rl.tryAcquire(61_001);
    expect(afterWindow.ok).toBe(true);
    if (afterWindow.ok) afterWindow.release();
  });

  test("authenticates hostToken, relays bosun.reply, enforces storage persistence/LRU notice, and throttles openLink", async () => {
    let clock = 10_000;
    const sentToWebView: Record<string, unknown>[] = [];
    const replyStatuses: ArtifactReplyStatus[] = [];
    const notices: string[] = [];
    const openedLinks: string[] = [];
    const persisted: { area: string; json: string }[] = [];

    const storage: ArtifactStorageStore = {
      async getArtifactStorage() {
        return { local: {}, session: {} };
      },
      async setArtifactStorage(_acc, _art, area, dataJson) {
        persisted.push({ area, json: dataJson });
        return { evicted: area === "local" ? ["art_old_1"] : [], bytes: dataJson.length };
      },
      async deleteArtifactStorage() {},
    };

    const bridge = new ArtifactBridge({
      account: "acc_1",
      threadId: "thr_1",
      artifact: activeArtifactItem(),
      hostToken: "secret-host-token",
      storage,
      storageDebounceMs: 0,
      now: () => clock,
      postToWebView: (raw) => sentToWebView.push(JSON.parse(raw)),
      onReplyStatus: (st) => replyStatuses.push(st),
      onStorageNotice: (msg) => notices.push(msg),
      onOpenExternalLink: (url) => openedLinks.push(url),
      replyPort: {
        async reply(_thread, input) {
          return { ok: true, outcome: "accepted", disposition: "dispatched", item: `msg_for_${input.artifact}` };
        },
      },
    });

    // Spoofed message with wrong hostToken is silently dropped
    await bridge.handleMessage(JSON.stringify({ hostToken: "wrong", type: "bosun.openLink", url: "https://example.com" }));
    expect(openedLinks).toHaveLength(0);

    // Valid openLink works, second within 5s cooldown is dropped, third after 5s works; javascript: scheme rejected
    await bridge.handleMessage(JSON.stringify({ hostToken: "secret-host-token", type: "bosun.openLink", url: "https://example.com/a" }));
    await bridge.handleMessage(JSON.stringify({ hostToken: "secret-host-token", type: "bosun.openLink", url: "https://example.com/b" }));
    clock += 5_001;
    await bridge.handleMessage(JSON.stringify({ hostToken: "secret-host-token", type: "bosun.openLink", url: "https://example.com/c" }));
    await bridge.handleMessage(JSON.stringify({ hostToken: "secret-host-token", type: "bosun.openLink", url: "javascript:alert(1)" }));
    expect(openedLinks).toEqual(["https://example.com/a", "https://example.com/c"]);

    // Storage write persists and surfaces LRU eviction notice
    await bridge.handleMessage(JSON.stringify({
      hostToken: "secret-host-token",
      type: "bosun.storageWrite",
      area: "local",
      op: "set",
      key: "filter",
      value: "errors",
    }));
    await Bun.sleep(10);
    expect(persisted).toEqual([{ area: "local", json: '{"filter":"errors"}' }]);
    expect(notices.some((n) => n.includes("20 MiB"))).toBe(true);

    // Reject oversized (> 5 MiB) storage write without calling store
    await bridge.handleMessage(JSON.stringify({
      hostToken: "secret-host-token",
      type: "bosun.storageWrite",
      area: "session",
      op: "set",
      key: "huge",
      value: "x".repeat(MAX_STORAGE_AREA_BYTES + 10),
    }));
    expect(notices.some((n) => n.includes("5 MiB"))).toBe(true);

    // Valid bosun.reply dispatches and forwards result back to WebView
    await bridge.handleMessage(JSON.stringify({
      hostToken: "secret-host-token",
      type: "bosun.reply",
      requestId: "rep_1",
      text: "Approve plan B",
      data: { choice: "B" },
    }));
    expect(replyStatuses.at(-1)).toMatchObject({ state: "sent", disposition: "dispatched" });
    expect(sentToWebView.at(-1)).toMatchObject({
      hostToken: "secret-host-token",
      type: "bosun.replyResult",
      requestId: "rep_1",
      ok: true,
      disposition: "dispatched",
    });

    // Empty reply rejected locally before hitting source
    await bridge.handleMessage(JSON.stringify({
      hostToken: "secret-host-token",
      type: "bosun.reply",
      requestId: "rep_2",
      text: "   ",
    }));
    expect(sentToWebView.at(-1)).toMatchObject({
      type: "bosun.replyResult",
      requestId: "rep_2",
      ok: false,
      reason: "invalid",
    });

    bridge.dispose();
  });

  test("regression: openLink blocks loopback/private/credential URLs, __proto__ storage key is safe, dispose flushes dirty state, and collectThreadArtifacts prefers deleted on equal version", async () => {
    const opened: string[] = [];
    const saved: string[] = [];
    let readyCount = 0;
    const bridge = new ArtifactBridge({
      account: "acc_1",
      threadId: "thr_1",
      artifact: activeArtifactItem(),
      hostToken: "tok",
      storageDebounceMs: 5_000,
      postToWebView: () => {},
      onReady: () => {
        readyCount += 1;
      },
      onOpenExternalLink: (url) => opened.push(url),
      storage: {
        async getArtifactStorage() {
          return { local: {}, session: {} };
        },
        async setArtifactStorage(_a, _id, _area, dataJson) {
          saved.push(dataJson);
          return { evicted: [], bytes: dataJson.length };
        },
        async deleteArtifactStorage() {},
      },
    });

    // Blocked loopback, private, and credentialed URLs (H10)
    for (const url of [
      "http://127.0.0.1:45123/shell/abc",
      "http://localhost:8080/",
      "http://[::1]:3000/",
      "http://192.168.1.1/",
      "http://10.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "https://user:pass@example.com/",
    ]) {
      await bridge.handleMessage(JSON.stringify({ hostToken: "tok", type: "bosun.openLink", url }));
    }
    expect(opened).toEqual([]);

    // bosun.ready triggers onReady callback (M7/H13)
    await bridge.handleMessage(JSON.stringify({ hostToken: "tok", type: "bosun.ready" }));
    expect(readyCount).toBe(1);

    // __proto__ key works safely in null-prototype storage map (M6)
    await bridge.handleMessage(JSON.stringify({
      hostToken: "tok",
      type: "bosun.storageWrite",
      area: "local",
      op: "set",
      key: "__proto__",
      value: "safe",
    }));
    expect(JSON.parse(bridge.storageSeedJson()).local["__proto__"]).toBe("safe");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // dispose() flushes pending dirty writes even with long debounce (M3)
    bridge.dispose();
    await Bun.sleep(10);
    expect(saved).toEqual(['{"__proto__":"safe"}']);

    // collectThreadArtifacts: deleted beats active at equal version regardless of order (L6)
    const folded = collectThreadArtifacts([
      { threadId: "thr_1", position: { epoch: 0, seq: 1 }, seq: 1, item: activeArtifactItem({ artifact: "art_x", id: "art_x", version: 2, state: "deleted", updatedAt: 100 }) },
      { threadId: "thr_1", position: { epoch: 0, seq: 2 }, seq: 2, item: activeArtifactItem({ artifact: "art_x", id: "art_x", version: 2, state: "active", updatedAt: 200 }) },
    ]);
    expect(folded).toEqual([]);
  });

  test("projectArtifactRecord preserves optional user-S3 storageId on active artifacts", () => {
    const storageId = "stg_abcdefghijklmnopqrstuvwxyz";
    const projected = projectArtifactRecord({
      item: "art_s3_1",
      kind: "artifact",
      ts: 1234,
      status: "completed",
      data: {
        artifact: "art_s3_1",
        version: 1,
        state: "active",
        title: "S3 Hosted Report",
        artifactKind: "html",
        bytes: 42,
        sha256: b64u(new Uint8Array(32).fill(7)),
        blob: b64u(new Uint8Array(32).fill(8)),
        fileKey: b64u(new Uint8Array(32).fill(9)),
        storageId,
        replies: true,
        updatedAt: 1234,
      },
    });
    expect(projected?.state).toBe("active");
    expect(projected?.storageId).toBe(storageId);
  });
});
