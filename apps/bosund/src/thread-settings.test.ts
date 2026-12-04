import { expect, test } from "bun:test";
import { FakeRuntimeAdapter } from "./adapters/fake.ts";
import type { StartRunInput } from "./adapters/types.ts";
import type { DiscoveryInventory } from "./inventory/discovery.ts";
import type { RuntimeInventory } from "./inventory/types.ts";
import { fixture, until } from "./testing/e2e.ts";
import { resolveSettings } from "./thread-settings.ts";
import type { AdapterFactory } from "./thread.ts";

const models: RuntimeInventory["models"] = [
  { id: "first", label: "First", default: true, efforts: ["low", "high"], defaultEffort: "low", fast: true },
  { id: "second", label: "Second", efforts: ["medium"], defaultEffort: "medium" },
];

test("a model patch resets unsupported inherited settings and rejects explicitly unsupported settings", () => {
  const defaults = resolveSettings(models, {});
  expect(defaults).toEqual({ model: "first", effort: "low", fast: false });
  const first = resolveSettings(models, { effort: "high", fast: true }, defaults);
  expect(resolveSettings(models, { model: "second" }, first)).toEqual({ model: "second", effort: "medium", fast: false });
  expect(resolveSettings(models, { model: null, effort: null, fast: null }, first)).toEqual(defaults);
  expect(() => resolveSettings(models, { model: "second", effort: "high" }, first)).toThrow("unsupported_setting");
  expect(() => resolveSettings(models, { model: "second", fast: true }, first)).toThrow("unsupported_setting");
  expect(resolveSettings(undefined, {})).toEqual({ model: null, effort: null, fast: false });
  expect(() => resolveSettings(undefined, { model: "first" })).toThrow("unsupported_setting");
});

test("settings apply at turn boundaries, dedupe and survive restart without changing create intent", async () => {
  const f = await fixture();
  const runtimes: RuntimeInventory[] = [{
    id: "claude", name: "Claude", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: 0, failure: null }, models,
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "fixture-account",
  };
  const starts: StartRunInput[] = [];
  const sessions: (string | undefined)[] = [];
  const openedModels: (string | undefined)[] = [];
  const openAdapter: AdapterFactory = async (_info, config) => {
    sessions.push(config.resume);
    openedModels.push(config.model);
    const adapter = await FakeRuntimeAdapter.open(config);
    const start = adapter.startRun.bind(adapter);
    adapter.startRun = input => { starts.push(structuredClone(input)); return start(input); };
    return adapter;
  };
  const options = { discovery: { name: "Fixture", inventory }, openAdapter };
  try {
    const first = await f.bosund(options);
    const { thread, nonce } = f.newThread();
    const create = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "claude", effort: "high", fast: true };
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
    const header = first.store.item(thread, "itm_thread");
    expect(header?.data).toMatchObject({ model: "first", effort: "high", fast: true });
    const sent = await f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
    expect(sent).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    expect(starts[0]?.settings).toEqual({ model: "first", effort: "high", fast: true });
    const notices = () => first.store.items(thread, "notice").filter(item => item.data.code === "settings_changed");
    const patch = { op: "thread_settings", thread, model: "second" };
    const id = "cmd_change_thread_settings";
    expect(await f.client.call(patch, { id })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    expect(await f.client.call(patch, { id })).toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ op: "thread_settings", thread, fast: false })).toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ ...patch, effort: "high" })).toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
    expect(notices().map(item => item.data)).toEqual([
      { code: "settings_changed", model: "second", effort: "medium", fast: false, after: sent.run },
    ]);
    expect(starts).toHaveLength(1);
    expect(first.store.item(thread, sent.run!)?.status).toBe("running");
    await f.client.call({ op: "send", thread, text: "finish", delivery: "steer", expectedRun: sent.run });
    await until(() => first.store.item(thread, sent.run!)?.status === "completed", 3000, "original run completed");
    expect(await f.client.call({ op: "send", thread, text: "echo now", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    expect(starts[1]?.settings).toEqual({ model: "second", effort: "medium", fast: false });
    expect(sessions).toHaveLength(1);
    const native = first.store.thread(thread)?.nativeThread;
    if (!native) throw new Error("Expected a resumable session");
    await first.bosund.stop();
    first.store.close();
    const restarted = await f.bosund(options);
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
    expect(await f.client.call({ ...create, effort: "low" })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(await f.client.call({ op: "send", thread, text: "after restart", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    expect(starts[2]?.settings).toEqual({ model: "second", effort: "medium", fast: false });
    expect(sessions).toEqual([undefined, native]);
    expect(openedModels).toEqual(["first", "second"]);
    expect(restarted.store.items(thread, "notice").filter(item => item.data.code === "settings_changed")).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
