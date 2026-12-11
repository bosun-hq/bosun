import { expect, test } from "bun:test";
import { absentLocalMachine, localStartupBanner, NO_BUNDLED_SERVICE_REASON } from "../../apps/client/src/enrollment/local-mode.ts";
import { openNativeLocalSession } from "../../apps/client/src/enrollment/local-session.ts";

function memory() {
  const values = new Map<string, unknown>();
  return {
    secureStore: {
      async get(slot: string) { return (values.get(slot) as string | undefined) ?? null; },
      async set(slot: string, value: string) { values.set(slot, value); },
      async delete(slot: string) { values.delete(slot); },
    },
    localStore: {
      async getSetting(_account: string | null, key: string) { return values.get(key) ?? null; },
      async setSetting(_account: string | null, key: string, value: unknown) { values.set(key, value); },
    },
  };
}

test("a build without the helper is settled from the first read and every action keeps it so", async () => {
  const port = absentLocalMachine();
  const settled = { status: "disabled" as const, reason: NO_BUNDLED_SERVICE_REASON, otherDataDirs: [] };
  expect(port.snapshot()).toEqual(settled);
  for (const action of [port.ensureReady, port.restart, port.disable, port.enable]) {
    expect(await action()).toEqual(settled);
  }
  // No 300ms starting window and no retry: the banner says why from the first frame.
  expect(localStartupBanner(port.snapshot(), 0)).toEqual({ kind: "disabled", text: NO_BUNDLED_SERVICE_REASON });
  // A service the person turned off keeps its own wording.
  expect(localStartupBanner({ status: "disabled", otherDataDirs: [] }, 0)?.text).toContain("已停用这台 Mac");
});

test("the local session of that build never starts or contacts a daemon, nor attaches one to an account", async () => {
  const touched: string[] = [];
  const reach = (name: string) => async (): Promise<never> => {
    touched.push(name);
    throw new Error(name);
  };
  const session = await openNativeLocalSession({
    bridge: { start: reach("start"), connectLocalRelay: reach("connect"), send: reach("send"), receive: reach("receive"), close: reach("close") },
    ...memory(),
    channel: "staging",
    bundledService: false,
  }, new AbortController().signal);
  try {
    expect(session.localMachine.snapshot()).toMatchObject({ status: "disabled", reason: NO_BUNDLED_SERVICE_REASON });
    expect(await session.localMachine.ensureReady()).toMatchObject({ status: "disabled" });
    expect(session.attachSignedInAccount).toBeUndefined();
    expect(session.detachSignedInAccount).toBeUndefined();
    expect(touched).toEqual([]);
  } finally { session.close(); }
});

test("a bundled helper that is missing at launch fails promptly instead of staying in starting", async () => {
  const session = await openNativeLocalSession({
    bridge: {
      async start() { throw new Error("bundle_missing"); },
      async connectLocalRelay(): Promise<number> { throw new Error("no socket"); },
      async send() {}, async receive() { return null; }, async close() {},
    },
    ...memory(),
    channel: "staging",
  }, new AbortController().signal);
  try {
    expect(await session.localMachine.ensureReady()).toMatchObject({ status: "failed", reason: "应用包内缺少本机服务组件，请重新安装 Bosun" });
  } finally { session.close(); }
});
