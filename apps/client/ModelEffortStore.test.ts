// The reasoning effort chosen in the picker is sent to the writer and survives a restart.
//   nsh test ModelEffortStore.test.ts
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { createStore } from "./src/store";

test("an in-thread effort change is sent as thread settings and remembered across a new store", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  await store.select("t-sync");
  await store.changeSettings({ runtime: "Claude Code", model: "opus", effort: "high" });
  expect(source.threadSettings.get("t-sync")).toEqual({ model: "opus", effort: "high" });
  expect(store.threadSettings().value).toEqual({ runtime: "Claude Code", model: "opus", effort: "high" });
  await store.modelChoices.settled();

  // A restart opens a new store on the same saved settings.
  const restarted = createStore(source);
  await restarted.modelChoices.loaded;
  await restarted.load();
  await restarted.select("t-sync");
  expect(restarted.threadSettings().value).toEqual({ runtime: "Claude Code", model: "opus", effort: "high" });
});

test("the new-thread choice is remembered per machine", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  store.modelChoices.rememberMachine("mac-mini", { runtime: "Codex", model: "gpt-6.2-sol", effort: "low", fast: false });
  await store.modelChoices.settled();
  const restarted = createStore(source);
  await restarted.modelChoices.loaded;
  expect(restarted.modelChoices.machines()["mac-mini"]).toEqual({ runtime: "Codex", model: "gpt-6.2-sol", effort: "low", fast: false });
});
