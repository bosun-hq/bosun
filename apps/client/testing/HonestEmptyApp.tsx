// The production window over a real source that knows no usage, status accounts, limits or servers:
// the cached projection with one stored thread. No fake data source, no native module.
import { mount, signal, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { CachedDataSource } from "../src/data/cached";
import { createStore, type Store } from "../src/store";

const empty = async () => [];

mount(() => {
  const store = signal<Store | null>(null);
  void CachedDataSource.open({
    listThreads: async () => [{
      id: "history", machineId: "machine",
      header: { title: "Cached thread", data: { runtime: "codex", project: { path: "/work/example" } } },
    }],
    timeline: empty, timelineAfter: empty, timelineAround: async () => null, search: empty, searchThread: empty,
  }).then((source) => {
    if (!source) return;
    const created = createStore(source);
    void created.load();
    store.set(created);
  });
  return <View class="flex-1"><If when={store()}>{(value) => <AppShell store={value()} />}</If></View>;
});
