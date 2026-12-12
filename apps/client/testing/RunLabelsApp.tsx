// A thread that switches runtime (换 agent) while it has history, for RunLabels.test.tsx: the production shells (`AppShell` on the desktop,
// `MobileShell` on the phone) on the fake source, which plays the writer: it accepts a switch the way the live source's verified header
// does (the next runtime epoch, the target's runtime, model and effort; every earlier item keeps the runtime it ran on), and the scripted
// agent's replies are new items after it. Host params: `shell=phone` (the phone's shell), `tokens=<n>` (stream speed), `cards=1` (the cards
// of `cards` below; `select:st0` opens the subtask's child thread).
//   probe `labels` lists, per assistant reply and subagent card of the open thread, `<id>|<runtime>|<model>|<effort>` as the store reads it
//   (`store.runLabelOf`): what each says it ran with. `switch-to:Codex` / `switch-to:Claude Code` accept a switch without the picker (the
//   phone's sheet has its own tests); `calls` logs the switches that reached the source.
import type { ModelEffort, RuntimeModel, RuntimeSummary } from "@bosun/identity";
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { runtimeNames } from "../src/data/runtime-labels";
import type { Machine, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const THREAD = "t-sign";
const levels: ModelEffort[] = ["low", "medium", "high"];
/** What the thread holds before the first switch: a user turn, a subagent of its run and the Claude Code reply. */
const history: TimelineItem[] = [
  { kind: "user", id: "u0", md: "补全签名测试" },
  { kind: "subagent", id: "sa0", title: "查调用方", state: "done", body: "找到 3 处调用", prompt: "查一下谁调用了 verify_signature" },
  { kind: "assistant", id: "a0", run: "run-original", md: "第一轮在 Claude Code 上完成。", streaming: false },
];
/** `cards=1`: the cards that name where they ran, none of them naming it themselves, written in the Claude Code run: a request, a question, a
 * usage-limit notice and a subtask (whose child thread opens with the task brief). They render only: nothing here is waited on. */
const cards: TimelineItem[] = [
  { kind: "approval", id: "ap0", who: "", cwd: ".", command: "git status", reason: "查看状态", state: "pending" },
  { kind: "question", id: "q0", machine: "", runtime: "", state: "waiting",
    questions: [{ id: "q", header: "范围", prompt: "改哪一处?", multiSelect: false, allowOther: true, options: [] }] },
  { kind: "limit_notice", id: "ln0", run: "run0", at: 1_700_000_000_000, failure: { class: "usage_limit", window: "five_hour", account: "acct_x", resetAt: null } },
  { kind: "subtask", id: "st0", target: "dev-vm · Codex · ~/src/pay-core", machineId: "dev-vm", title: "补测试", state: "running", body: "运行中", brief: "为 verify_signature 补测试" },
];

class Source extends FakeDataSource {
  readonly calls = signal<string[]>([]);

  override async threads() {
    const model = host.params.reportedModel;
    return (await super.threads()).map(thread => thread.id === THREAD && typeof model === "string"
      ? { ...thread, reportedModels: { "run-original": model } } : thread);
  }

  override async machines(): Promise<Machine[]> {
    const runtime = (id: RuntimeSummary["id"], models: [string, string][]): RuntimeSummary => ({
      id, version: "fixture", login: "logged_in", accountCount: 1, healthy: true, limits: [],
      models: models.map(([modelId, label]): RuntimeModel => ({ id: modelId, label, efforts: levels, defaultEffort: "medium" })),
    });
    return (await super.machines()).map((machine) => !machine.online ? machine : {
      ...machine, runtimes: [runtime("claude", [["Opus", "Opus 5.5"]]), runtime("codex", [["GPT-5", "GPT-6.2 Sol"]])],
    });
  }
}

mount(() => {
  const source = new Source({ connectDelayMs: 0, tokensPerSecond: Number(host.params.tokens ?? 200),
    timelineFixture: (thread, fallback) => thread === THREAD ? (host.params.cards === "1" ? [...history.slice(0, 2), ...cards, ...history.slice(2)] : history) : fallback });
  const accept = (runtime: string, settings: { model?: string; effort?: string } = {}) => {
    source.calls.update((all) => [...all, `switch:${runtime}`]);
    const name = runtimeNames[runtime as keyof typeof runtimeNames];
    if (!name) throw new Error("unknown runtime");
    source.applyRuntimeSwitch(THREAD, name, { model: settings.model ?? (name === "Codex" ? "GPT-5" : "Opus"), ...(settings.effort && { effort: settings.effort }) });
  };
  Object.assign(source, {
    switchThreadRuntime: async (_thread: string, _epoch: number, runtime: string, settings?: { model?: string; effort?: string }) => accept(runtime, settings),
  });
  const store = createStore(source);
  void store.load();
  const phone = host.params.shell === "phone";
  const lines = () => store.items().flatMap((item) => {
    if (item.kind !== "assistant" && item.kind !== "subagent") return [];
    const { runtime = "", model = "", effort = "" } = store.runLabelOf(item.id);
    return [`${item.id}|${runtime}|${model}|${effort}`];
  });
  return (
    <>
      {phone ? <MobileShell store={store} projectSource={new FakeProjectSource()} /> : <AppShell store={store} projectSource={new FakeProjectSource()} />}
      <Text testID="labels" class="absolute opacity-0">{lines().join("\n")}</Text>
      <Text testID="calls" class="absolute opacity-0">{source.calls().join("\n")}</Text>
      <View testID="select:st0" role="button" onPress={() => store.select("st0")} class="absolute h-1 w-1 opacity-0" />
      <View testID="switch-to:Codex" role="button" onPress={() => accept("codex")} class="absolute h-1 w-1 opacity-0" />
      <View testID="switch-to:Claude Code" role="button" onPress={() => accept("claude")} class="absolute h-1 w-1 opacity-0" />
    </>
  );
});
