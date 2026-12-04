// For ThreadLayout.test.tsx: the app shell on the
// fake source, plus buttons that start a project thread that never finishes creating (the pending
// first message) and print where the named views are. No native `bosun/*` module, so it runs headless.
import { signal, Text, View } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import type { CommandActions, NewThread, ProjectThreadResult } from "../src/commands/types";
import { FakeDataSource } from "./fixtures/fake";
import type { Location } from "../src/data/types";
import { AppShell } from "../src/AppShell";
import { createStore } from "../src/store";
import { frameOf } from "../src/ui/measure";

export const LOCATION: Location = { machineId: "m-mini", runtime: "Claude Code", project: "pay-gateway",
  path: "/work/pay-gateway", branch: "main", model: "Opus", mode: "需审批" };
const INPUT: NewThread = { machineId: "m-mini", projectId: "prj_pay", runtime: "claude" };

class Source extends FakeDataSource {
  commandActions: CommandActions = {
    createThread: async () => { throw new Error("unexpected create"); },
    promoteQueued: async () => {}, retryQueued: async () => {}, answer: async () => {},
    provideSecret: async () => {}, declineSecret: async () => {}, deleteSecret: async () => {},
    // The machine never answers: the thread stays a pending first message.
    startProjectThread: () => new Promise<ProjectThreadResult>(() => {}),
  };
  override connection() { return "connected" as const; }
}

export function ThreadLayout() {
  const store = createStore(new Source({ connectDelayMs: 0 }));
  void store.load();
  const out = signal("");
  const measure = async () => {
    const names = ["workspace-panel", "composer-column", "composer-card", "timeline-column", "details-column", "prompt-nav", "composer-dock"];
    const frames = await Promise.all(names.map(async name => [name, await frameOf(name)] as const));
    out.set(frames.map(([name, f]) => f ? `${name}=${Math.round(f.x)},${Math.round(f.width)},${Math.round(f.y)},${Math.round(f.height)}` : `${name}=none`).join(" "));
  };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={new FakeProjectSource()} />
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        <View role="button" testID="probe-start" onPress={() => void store.startProjectThread(INPUT, "修复支付回调偶发 500\n第二行不进标题", LOCATION).catch(() => {})} class="bg-surface px-1">
          <Text class="text-[10px]">start</Text>
        </View>
        <View role="button" testID="probe-measure" onPress={() => void measure()} class="bg-surface px-1">
          <Text class="text-[10px]">measure</Text>
        </View>
        <Text testID="probe-out" class="text-[10px]">{out()}</Text>
      </View>
    </View>
  );
}
