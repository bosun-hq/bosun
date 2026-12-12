// "How to sign in" on the production shell over the fake source: Mac mini reports its runtimes and a terminal policy.
// Params:
//   terminal   what Mac mini says about terminals: account (default) | disabled | none (no terminal instance advertised)
//   projects   1 (default): its threads are in pay-gateway only | 2: also in berth
//   phone=1    the iPhone machine screen instead of the desktop shell
// Every terminal open and input the source receives is printed in `fixture-calls`.
import { host, mount, signal, Text, View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { AppShell } from "../src/AppShell";
import type { TerminalTransport } from "../src/data/terminal";
import type { Machine, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import type { MobileEnv } from "../src/ui/mobile/env";
import { createMobileNav } from "../src/ui/mobile/nav";
import { MachineScreen, RuntimeScreen } from "../src/ui/mobile/MachineScreen";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const calls = signal<string[]>([]);
const record = (entry: string) => calls.update(list => [...list, entry]);

const runtime = (id: RuntimeSummary["id"], login: RuntimeSummary["login"]): RuntimeSummary =>
  ({ id, version: "1.0.0", login, accountCount: null, limits: [], healthy: true });

class SignInSource extends FakeDataSource {
  override async machines(): Promise<Machine[]> {
    const terminal = String(host.params.terminal ?? "account");
    return (await super.machines()).map(machine => machine.id !== "mac-mini" ? machine : {
      ...machine, runtimes: [runtime("claude", "logged_in"), runtime("codex", "unknown"), runtime("dsh", "logged_in")],
      terminalPolicy: { mode: terminal === "disabled" ? "disabled" as const : "account" as const, revision: 1, localOverride: null },
      terminalInstance: terminal === "none" ? undefined : machine.terminalInstance,
    });
  }
}

function source() {
  const fake = new SignInSource();
  const registered: Record<string, string> = { "t-pay": "prj_pay-gateway", "t-sign": "prj_pay-gateway",
    ...(host.params.projects === "2" && { "t-berth": "prj_berth" }) };
  const threads = (fake as unknown as { threadsById: Map<string, { summary: ThreadSummary }> }).threadsById;
  for (const [id, projectId] of Object.entries(registered)) {
    const summary = threads.get(id)!.summary;
    summary.location = { ...summary.location, projectId };
  }
  const real = fake.terminalTransport;
  const terminalTransport: TerminalTransport = { open(request) {
    record(`open ${request.threadId} ${request.machineId}`);
    const handle = real.open(request);
    return { ...handle, input: bytes => { record("input"); return handle.input(bytes); } };
  } };
  return Object.assign(fake, { terminalTransport });
}

mount(() => {
  const store = createStore(source());
  void store.load();
  const projectSource = new FakeProjectSource();
  const nav = createMobileNav();
  const selectedRuntime = () => {
    const route = nav.stack.routes().at(-1);
    return route?.kind === "runtime" ? route.runtime : undefined;
  };
  const env = { store, nav, now: Date.now, bottomInset: () => 0 } as unknown as MobileEnv;
  return <View class="flex-1 bg-background">
    <If when={host.params.phone} else={<AppShell store={store} projectSource={projectSource} />}>
      <If when={selectedRuntime()} else={<MachineScreen env={env} id="mac-mini" />}>{runtime =>
          <RuntimeScreen env={env} id="mac-mini" runtime={runtime()} />}</If>
    </If>
    <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
  </View>;
});
