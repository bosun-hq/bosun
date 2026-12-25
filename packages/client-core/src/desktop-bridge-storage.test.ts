import { expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./index.ts";

const config = {
  storageId: "s3_1", enabled: true, provider: "minio", endpoint: "https://s3.example.com", region: "us-east-1", bucket: "files", prefix: "",
  accessKeyIdMask: "AKIA••••PLE1", forcePathStyle: true, allowInsecureLocal: false, updatedAt: 9, keyRotatedAt: 5,
};
const draft = {
  provider: "minio", endpoint: "https://s3.example.com", region: "us-east-1", bucket: "files", prefix: "",
  accessKeyId: "AKIAEXAMPLE1", secretAccessKey: "s", forcePathStyle: true, allowInsecureLocal: false,
} as const;

function snapshot(settings: object, auth: object = { kind: "signed_in", account_id: "acc_1", device_id: "dev_1" }) {
  return {
    state: { connectionState: "connected", authState: auth, machines: [], projects: [], threads: [], attention: [], subtasks: [], settings },
    threadDetails: {},
    devices: [{ device: "a", name: "旧电脑", role: "client", revokedAt: 6 }, { device: "b", name: "更早的", role: "client", revokedAt: 4 }],
  } as never;
}

function open(initial: never, storage = true) {
  const actions: Record<string, unknown>[] = [];
  const host = { answer: () => Response.json({ ok: true, outcome: null }) };
  const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", storage }, initial, {
    fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
      if (!init?.body) return new Response("{}", { status: 404 });
      const action = JSON.parse(init.body);
      if (!/storage/i.test(action.kind)) return Response.json({ ok: true, outcome: {} });
      actions.push(action);
      return host.answer();
    }) as never,
  });
  return { bridge, actions, host };
}

test("the page sees where files go, but not before the settings were read", () => {
  const early = open(snapshot({}));
  expect(early.bridge.storage!.status()).toMatchObject({ mode: "server", ready: false });
  early.bridge.close();
  const { bridge } = open(snapshot({ storage: { mode: "user_s3", config, lastFailure: "access_denied" } }));
  const storage = bridge.storage!;
  expect(storage.status()).toEqual({
    mode: "user_s3", config: config as never, lastFailure: "密钥没有这个存储桶的写入、读取或删除权限",
    rotationRecommended: true, removedDeviceNames: ["旧电脑"], ready: true,
  });
  expect([storage.knowsStorageId("s3_1"), storage.knowsStorageId("s3_2")]).toEqual([true, false]);
  bridge.close();
});

test("a test, a save, a pause and a removal go to the app", async () => {
  const { bridge, actions, host } = open(snapshot({ storage: { mode: "server" } }));
  const storage = bridge.storage!;
  let heard = 0;
  storage.subscribe(() => heard++);
  host.answer = () => Response.json({ ok: true, outcome: { kind: "storageTested", checkedAt: 7, failed: { step: "get", code: "access_denied" } } });
  const seen: string[][] = [];
  const failed = await storage.testConnection(draft, result => seen.push(result.steps.map(step => step.status)));
  expect(seen).toEqual([["running", "pending", "pending"], ["passed", "failed", "skipped"]]);
  expect(failed).toMatchObject({ ok: false, code: "access_denied", checkedAt: 7 });
  host.answer = () => Response.json({ ok: true, outcome: { kind: "storageTested", checkedAt: 8, failed: null } });
  expect(await storage.testConnection()).toMatchObject({ ok: true, steps: [{ status: "passed" }, { status: "passed" }, { status: "passed" }] });
  expect(heard).toBe(0);
  host.answer = () => Response.json({ ok: true, outcome: null, snapshot: snapshot({ storage: { mode: "user_s3", config } }) });
  await storage.saveConfig(draft, { rotateOnly: true });
  expect(heard).toBe(1);
  await storage.setEnabled(false);
  await storage.deleteConfig();
  expect(actions).toEqual([
    { kind: "testStorage", draft, rotateOnly: false },
    { kind: "testStorage", rotateOnly: false },
    { kind: "saveStorage", draft, rotateOnly: true },
    { kind: "switchStorage", enabled: false },
    { kind: "deleteStorage" },
  ]);
  host.answer = () => Response.json({ ok: false, code: "invalid_endpoint", error: "x" }, { status: 400 });
  await expect(storage.saveConfig(draft)).rejects.toThrow("Endpoint 地址无效");
  bridge.close();
});

test("an older app and an app without an account have no storage to set up", () => {
  for (const { bridge } of [open(snapshot({}), false), open(snapshot({}, { kind: "local_only" }))]) {
    expect(bridge.storage).toBeUndefined();
    bridge.close();
  }
});
