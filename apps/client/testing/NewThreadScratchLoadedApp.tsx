// Headless: `nsh test NewThreadScratch.test.tsx`. A live-shaped source with one machine that advertises `scratchThreads: true`
// and one thread whose summary comes from the real summarizer over a `project: null` header (§5.2.1), so the sidebar group,
// the thread page and the composer name it from data, not from what the new-thread page typed. Keys:
//   alt+x  the machine stops advertising scratch threads (a refreshed inventory event)
import { keymap, mount } from "nsh";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import type { DataEvent, Machine } from "../src/data/types";
import type { ProjectSource } from "../src/data/projects";
import { summarize } from "../src/data/record-view";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { healthyMachine } from "./firstRun";

const SCRATCH = "thr_scratch";
const summary = summarize(SCRATCH, "mini", [{ item: "itm_thread", kind: "thread", status: "completed", ts: 1,
  data: { runtime: "claude", project: null, title: "scratch task" } }]);

class Source extends FakeDataSource {
  advertises = true;
  private observers = new Set<(event: DataEvent) => void>();
  override async machines(): Promise<Machine[]> {
    return [this.advertises ? { ...healthyMachine, scratchThreads: true } : healthyMachine];
  }
  override async threads() { return [...await super.threads(), { ...summary, seq: 1 }]; }
  override async thread(id: string) {
    // A project-less thread has no preview servers or pull requests from the demo project.
    return id === SCRATCH ? { ...await super.thread("t-pay"), summary, details: null } : super.thread(id);
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.observers.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.observers.delete(listener); stop(); };
  }
  async stopAdvertising() {
    this.advertises = false;
    const machines = await this.machines();
    for (const observer of this.observers) observer({ type: "machines", machines });
  }
}

mount(() => {
  const source = new Source();
  async function unavailable(): Promise<never> { throw new Error("unused fixture action"); }
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable,
    answer: unavailable, provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async startProjectThread() { return { thread: SCRATCH, message: "accepted" }; },
  };
  const projectSource: ProjectSource = { async projects() { return []; } };
  Object.assign(source, { projectSource, commandActions, connection: () => "connected" as const });
  const store = createStore(source);
  void store.load().then(() => store.view.set("new"));
  keymap.bind({ "alt+x": () => void source.stopAdvertising() }, { when: "always" });
  return <AppShell store={store} />;
});
