// Test app for LoadingStates.test.tsx: exercises P4.1 quota loading (>300ms skeleton, >10s slow,
// error + Retry + next retry countdown, rate-limited open refresh) and P4.2 thread list / thread open / terminal states.
import { host, mount, signal, Text, View } from "nsh";
import { ProtocolError } from "@bosun/protocol";
import { FakeDataSource } from "./fixtures/fake";
import type { DataSource } from "../src/data/source";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { createLoadPhase } from "../src/ui/loadState";
import { LiveQuotaTab } from "../src/ui/usage/LiveQuotaTab";
import { StatusBar } from "../src/ui/StatusBar";
import { Sidebar } from "../src/ui/Sidebar";
import { ThreadView } from "../src/ui/ThreadView";

mount(() => {
  const mode = host.params.mode ?? "quota";
  if (mode === "load-phase") {
    const busy = signal(true);
    const tick = signal(0);
    const scope = signal("thr_1");
    const phase = createLoadPhase(() => {
      tick();
      return busy();
    }, () => scope());
    return (
      <View testID="load-phase-harness" class="flex-1 gap-2 bg-background p-4">
        <Text testID="load-phase-value">{`phase:${phase()}`}</Text>
        <View testID="load-phase-tick" role="button" onPress={() => tick.update((n) => n + 1)}><Text>tick</Text></View>
        <View testID="load-phase-switch" role="button" onPress={() => scope.set("thr_2")}><Text>switch</Text></View>
        <View testID="load-phase-done" role="button" onPress={() => busy.set(false)}><Text>done</Text></View>
      </View>
    );
  }

  const quotaCalls = signal(0);
  let resolveQuota: (() => void) | undefined;
  let rejectQuota: ((err: Error) => void) | undefined;
  let resolveThreads: (() => void) | undefined;
  let rejectThreads: ((err: Error) => void) | undefined;
  let threadsFailedOnce = false;
  let clockLagMs = 0;

  const source = new FakeDataSource({ connectDelayMs: 0 });
  const baseMachines = source.machines.bind(source);
  const baseThreads = source.threads.bind(source);
  const baseNow = source.limits.now.bind(source.limits);
  source.limits.now = () => baseNow() - clockLagMs;

  let currentMachines: Machine[] = [];
  const makeMachine = (withQuota: boolean, online = true): Machine => ({
    id: "m-mini",
    name: "Mac mini",
    online,
    lastSeen: "刚刚",
    runtimes: [
      {
        id: "codex",
        version: "0.172.0",
        login: "logged_in",
        accountCount: 1,
        healthy: true,
        limits: withQuota
          ? [{ window: "five_hour", remaining: 0.8, limited: false, resetAt: source.limits.now() + 3_600_000, observedAt: source.limits.now() }]
          : [],
      },
    ],
  });

  if (mode === "quota" || mode === "quota-populated") {
    currentMachines = [makeMachine(mode === "quota-populated")];
    source.machines = async () => currentMachines;
    (source as DataSource).refreshQuota = async () => {
      quotaCalls.update((n) => n + 1);
      await new Promise<void>((resolve, reject) => {
        resolveQuota = resolve;
        rejectQuota = reject;
      });
    };
  } else if (mode === "threads") {
    source.threads = async () => {
      await new Promise<void>((resolve, reject) => {
        resolveThreads = resolve;
        rejectThreads = reject;
      });
      return baseThreads();
    };
    source.machines = baseMachines;
  }

  const store = createStore(source);
  void store.load();
  const emit = (source as unknown as { emit: (e: unknown) => void }).emit.bind(source);

  return (
    <View class="flex-1 bg-background p-4">
      <View class="flex-row flex-wrap gap-2 pb-2">
        <Text testID="quota-calls">{`quota-calls:${quotaCalls()}`}</Text>
        <Text testID="quota-phase">{`quota-phase:${store.quotaRefresh().phase}`}</Text>
        <View testID="quota-ok" role="button" onPress={() => { resolveQuota?.(); resolveQuota = rejectQuota = undefined; }}><Text>ok</Text></View>
        <View testID="quota-fail-429" role="button" onPress={() => { rejectQuota?.(new ProtocolError("rate_limited", "429")); resolveQuota = rejectQuota = undefined; }}><Text>fail429</Text></View>
        <View testID="quota-fail" role="button" onPress={() => { rejectQuota?.(new Error("boom")); resolveQuota = rejectQuota = undefined; }}><Text>fail</Text></View>
        <View testID="quota-lag-5" role="button" onPress={() => { clockLagMs = 5; }}><Text>lag5</Text></View>
        <View testID="quota-lag-0" role="button" onPress={() => { clockLagMs = 0; }}><Text>lag0</Text></View>
        <View testID="quota-disconnect" role="button" onPress={() => { emit({ type: "connection", state: "offline" }); }}><Text>disc</Text></View>
        <View testID="quota-reconnect" role="button" onPress={() => { emit({ type: "connection", state: "connected" }); }}><Text>reconn</Text></View>
        <View testID="quota-manual" role="button" onPress={() => { void store.refreshQuota({ manual: true }); }}><Text>manual</Text></View>
        <View testID="quota-push-fresh" role="button" onPress={() => {
          currentMachines = [makeMachine(true)];
          emit({ type: "machines", machines: currentMachines });
        }}><Text>fresh</Text></View>
        <View testID="threads-ok" role="button" onPress={() => { resolveThreads?.(); resolveThreads = rejectThreads = undefined; }}><Text>threads-ok</Text></View>
        <View testID="threads-fail" role="button" onPress={() => {
          threadsFailedOnce = true;
          rejectThreads?.(new Error("offline"));
          resolveThreads = rejectThreads = undefined;
        }}><Text>threads-fail</Text></View>
        <Text testID="threads-failed-flag">{String(threadsFailedOnce)}</Text>
      </View>
      <If when={mode === "quota" || mode === "quota-populated"}>
        <View class="flex-1 gap-4">
          <LiveQuotaTab store={store} account={() => null} />
          <StatusBar store={store} width={1200} />
        </View>
      </If>
      <If when={mode === "threads"}>
        <View class="flex-1 flex-row">
          <Sidebar store={store} onNewProject={() => {}} />
          <ThreadView store={store} />
        </View>
      </If>
    </View>
  );
});
