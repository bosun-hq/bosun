// The consent controller behind Settings → 从 T3 导入 "这台 Mac": reads the paired daemon, applies one choice at a time to the
// enrollment the read returned, and re-reads after a failed change because its outcome is unknown.
import { describe, expect, test } from "bun:test";
import { nativeHistoryConsent, type NativeHistoryPort, type NativeHistoryStatus } from "../../apps/client/src/data/native-history-consent";

const status = (enabled: boolean, device = "dev_mini"): NativeHistoryStatus => ({ account: "acct", device, enabled });

function port(overrides: Partial<NativeHistoryPort> = {}) {
  const calls: string[] = [];
  const value: NativeHistoryPort = {
    read: async () => { calls.push("read"); return status(false); },
    set: async (device, enabled) => { calls.push(`set:${device}:${enabled}`); return status(enabled, device); },
    ...overrides,
  };
  return { value, calls };
}

describe("reading", () => {
  test("starts loading and becomes ready with the daemon's choice", async () => {
    const { value } = port();
    const consent = nativeHistoryConsent(value);
    expect(consent.state()).toEqual({ kind: "loading" });
    await consent.refresh();
    expect(consent.state()).toEqual({ kind: "ready", enabled: false, device: "dev_mini", busy: false, failed: false, stale: false });
  });

  test("no paired daemon on this Mac: unavailable, so the control is not drawn", async () => {
    const consent = nativeHistoryConsent(port({ read: async () => { throw new Error("native_history_unavailable"); } }).value);
    await consent.refresh();
    expect(consent.state()).toEqual({ kind: "unavailable" });
  });

  test("two reads at once ask the daemon once", async () => {
    const { value, calls } = port();
    const consent = nativeHistoryConsent(value);
    await Promise.all([consent.refresh(), consent.refresh()]);
    expect(calls).toEqual(["read"]);
  });
});

describe("changing", () => {
  test("applies the choice to the enrollment the read returned and shows the answer", async () => {
    const { value, calls } = port();
    const consent = nativeHistoryConsent(value);
    await consent.refresh();
    const seen: string[] = [];
    consent.subscribe(() => seen.push(JSON.stringify(consent.state())));
    await consent.set(true);
    expect(calls).toEqual(["read", "set:dev_mini:true"]);
    expect(consent.state()).toEqual({ kind: "ready", enabled: true, device: "dev_mini", busy: false, failed: false, stale: false });
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[0]!)).toMatchObject({ busy: true });
  });

  test("does nothing before the first read, when unavailable, or while another change is running", async () => {
    const { value, calls } = port();
    const consent = nativeHistoryConsent(value);
    await consent.set(true);
    expect(calls).toEqual([]);
    await consent.refresh();
    let release: (() => void) | undefined;
    const slow = port({ set: (device, enabled) => new Promise(resolve => { release = () => resolve(status(enabled, device)); }) });
    const second = nativeHistoryConsent(slow.value);
    await second.refresh();
    const first = second.set(true);
    await second.set(false);
    release?.();
    await first;
    expect(second.state()).toMatchObject({ enabled: true, busy: false });
  });

  test("a failed change is read back: the daemon's answer is shown and the failure is said", async () => {
    let enabled = false;
    const { value, calls } = port({
      read: async () => status(enabled),
      set: async () => { enabled = true; throw new Error("timed out after the daemon applied it"); },
    });
    const consent = nativeHistoryConsent(value);
    await consent.refresh();
    await consent.set(true);
    expect(consent.state()).toEqual({ kind: "ready", enabled: true, device: "dev_mini", busy: false, failed: true, stale: false });
    expect(calls).toEqual([]);
  });

  test("a failure after which the daemon does not answer either keeps the row, with the last value, failed and unchangeable", async () => {
    let reads = 0;
    const { value, calls } = port({
      read: async () => { if (reads++ > 0) throw new Error("gone"); return status(false); },
      set: async (device, enabled) => { calls.push(`set:${device}:${enabled}`); throw new Error("busy"); },
    });
    const consent = nativeHistoryConsent(value, 10_000);
    try {
      await consent.refresh();
      await consent.set(true);
      expect(consent.state()).toEqual({ kind: "ready", enabled: false, device: "dev_mini", busy: false, failed: true, stale: true });
      // Nothing more is sent while the daemon is silent.
      await consent.set(true);
      expect(calls).toEqual(["set:dev_mini:true"]);
    } finally { consent.dispose(); }
  });

  test("a silent daemon is asked again, and its answer replaces the stale value and clears the failure", async () => {
    let up = true, enabled = false;
    const { value } = port({
      read: async () => { if (!up) throw new Error("gone"); return status(enabled); },
      set: async () => { up = false; enabled = true; throw new Error("timed out"); },
    });
    const consent = nativeHistoryConsent(value, 5);
    try {
      await consent.refresh();
      await consent.set(true);
      expect(consent.state()).toMatchObject({ stale: true, failed: true, enabled: false });
      await Bun.sleep(30);
      expect(consent.state()).toMatchObject({ stale: true, enabled: false });
      up = true;
      await Bun.sleep(30);
      expect(consent.state()).toEqual({ kind: "ready", enabled: true, device: "dev_mini", busy: false, failed: false, stale: false });
    } finally { consent.dispose(); }
  });

  test("dispose stops the asking", async () => {
    let reads = 0;
    const { value } = port({ read: async () => { if (reads++ > 0) throw new Error("gone"); return status(false); }, set: async () => { throw new Error("x"); } });
    const consent = nativeHistoryConsent(value, 5);
    await consent.refresh();
    await consent.set(true);
    const before = reads;
    consent.dispose();
    await Bun.sleep(40);
    expect(reads).toBe(before);
  });

  test("a daemon that never answered is unavailable, not stale", async () => {
    const consent = nativeHistoryConsent(port({ read: async () => { throw new Error("gone"); } }).value, 5);
    await consent.refresh();
    expect(consent.state()).toEqual({ kind: "unavailable" });
    await Bun.sleep(30);
    expect(consent.state()).toEqual({ kind: "unavailable" });
  });

  test("a new change clears the earlier failure", async () => {
    let fail = true;
    const { value } = port({ set: async (device, enabled) => { if (fail) throw new Error("x"); return status(enabled, device); } });
    const consent = nativeHistoryConsent(value);
    await consent.refresh();
    await consent.set(true);
    expect(consent.state()).toMatchObject({ failed: true, enabled: false });
    fail = false;
    await consent.set(true);
    expect(consent.state()).toMatchObject({ failed: false, enabled: true });
  });

  test("unsubscribe stops the notifications", async () => {
    const consent = nativeHistoryConsent(port().value);
    let count = 0;
    const off = consent.subscribe(() => { count++; });
    await consent.refresh();
    off();
    await consent.refresh();
    expect(count).toBe(1);
  });
});
