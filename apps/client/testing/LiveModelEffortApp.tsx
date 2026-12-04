import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { FakeDataSource } from "./fixtures/fake";
import { summarize } from "../src/data/record-view";
import type { DataEvent, Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { Composer } from "../src/ui/Composer";

const thread = "t-pay";
const settings = { model: "haiku", effort: "low", fast: false };
const row = (item: string, kind: RecordBody["kind"], status: RecordBody["status"], data = {}): RecordBody =>
  ({ item, kind, status, ts: 1, data });

class Source extends FakeDataSource {
  private rows = [row("itm_thread", "thread", "completed", { runtime: "claude", ...settings })];
  private revision = 1;
  private run: string | null = null;
  private acknowledge: (() => void) | undefined;
  readonly lastSettingsPatch = signal("");
  private readonly projectionListeners = new Set<(event: DataEvent) => void>();

  override async machines(): Promise<Machine[]> { return this.inventory("full"); }
  private inventory(state: "none" | "stale" | "full"): Machine[] {
    return [{ id: "mac-mini", name: "Fixture", online: true, lastSeen: "", runtimes: state === "none" ? [] : [{
      id: "claude", version: "fixture", login: "logged_in", accountCount: 1, healthy: true, limits: [],
      models: [{ id: "haiku", label: "Haiku 5.5", efforts: state === "stale" ? ["medium", "high"] : ["low", "medium", "high"],
        defaultEffort: "medium", fast: true }],
    }] }];
  }
  reportInventory(state: "none" | "stale" | "full") {
    for (const listener of this.projectionListeners) listener({ type: "machines", machines: this.inventory(state) });
  }
  override async setThreadSettings(id: string, patch: { model?: string; effort?: string; fast?: boolean }) {
    await super.setThreadSettings(id, patch);
    this.lastSettingsPatch.set(JSON.stringify(patch));
    await new Promise<void>(resolve => { this.acknowledge = resolve; });
  }
  acknowledgeSettings() {
    this.acknowledge?.();
    this.acknowledge = undefined;
  }
  override async thread(id: string) {
    const snapshot = await super.thread(id);
    return id === thread
      ? { ...snapshot, summary: this.summary(), run: this.run, seq: this.revision }
      : snapshot;
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.projectionListeners.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.projectionListeners.delete(listener); stop(); };
  }
  private summary() { return summarize(thread, "mac-mini", this.rows); }
  publish(record: RecordBody, run = this.run) {
    this.rows = [...this.rows.filter(r => r.item !== record.item), record];
    this.run = run;
    const seq = ++this.revision;
    for (const listener of this.projectionListeners) {
      listener({ type: "thread", summary: this.summary(), seq });
      listener({ type: "turn", threadId: thread, run, seq });
    }
  }
}

mount(() => {
  const source = new Source({ connectDelayMs: 0 });
  const store = createStore(source);
  cleanup(() => store.dispose());
  store.modelChoices.rememberThread(thread, { runtime: "Claude Code", model: "haiku", effort: "high" });
  void store.load().then(() => store.select(thread));
  keymap.bind({
    "alt+r": () => source.publish(row("run_first", "run", "running"), "run_first"),
    "alt+a": () => source.acknowledgeSettings(),
    "alt+h": () => source.publish(row("ntc_high", "notice", "completed",
      { ...settings, code: "settings_changed", effort: "high", after: "run_first" })),
    "alt+b": () => {
      source.publish(row("run_first", "run", "completed"), null);
      source.publish(row("run_second", "run", "running"), "run_second");
    },
    "alt+w": () => source.publish(row("ntc_medium", "notice", "completed",
      { ...settings, code: "settings_changed", effort: "medium", after: "run_second" })),
    "alt+e": () => source.publish(row("run_second", "run", "completed"), null),
    "alt+i": () => source.reportInventory("none"),
    "alt+u": () => source.reportInventory("stale"),
    "alt+o": () => void store.select("t-sync"),
    "alt+p": () => void store.select(thread),
  }, { when: "always" });
  return <View class="flex-1 justify-end">
    <Text testID="settings-patch">{source.lastSettingsPatch()}</Text>
    <Composer store={store} />
  </View>;
});
