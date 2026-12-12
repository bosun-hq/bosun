import { cleanup, host, keymap, mount, signal, Text, View } from "nsh";
import type { RuntimeUpdate } from "@bosun/identity";
import type { CommandActions } from "../src/commands/types";
import type { TerminalTransport } from "../src/data/terminal";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage } from "../src/ui/settings/SettingsPage";
import { TerminalDock } from "../src/ui/TerminalPanel";
import { createMobileNav } from "../src/ui/mobile/nav";
import { MachineScreen, RuntimeScreen } from "../src/ui/mobile/MachineScreen";
import { FakeDataSource } from "./fixtures/fake";

// Runtime CLI update hints (protocol §5.16) on a scripted machine. Params:
//   page      machines (default, mac-mini's page) | runtimes | mobile
//   checks    on (default) | off | operator | none (an older machine)
//   row       command (default) | held | expiring (7 days old in one minute) | app
//   policy    terminal policy mode (default account)
//   projects=0   no project is registered
//   error     the code the terminal reports instead of opening
//   alt+g     the machine goes offline while a sheet is open
//   alt+s     Settings opens again after a terminal closed it
// Signed commands are logged as `call …`; `input N` counts terminal input frames, which must stay 0.
const unavailable = async () => { throw new Error("Unavailable in the runtime update fixture"); };
const param = (name: string, fallback: string) => String(host.params[name] ?? fallback);
const DAY = 86_400_000;

// One instant for every read of the scripted inventory, so its times do not move.
const started = Date.now();
const update = (): RuntimeUpdate => {
  const base = { v: 1, kind: "npm_global", source: "npm", channel: "latest", checkedAt: started - 3 * 3_600_000 } as const;
  switch (param("row", "command")) {
    case "held": return { ...base, status: "held", latest: "2.1.0", hint: "docs", reason: "quarantined" };
    case "expiring": return { ...base, status: "newer", latest: "2.1.0", offer: "2.1.0", hint: "command", checkedAt: started - 7 * DAY + 60_000 };
    case "app": return { v: 1, kind: "app_bundle", source: "none", channel: null, status: "unchecked", hint: "app", reason: "app_managed" };
    default: return { ...base, status: "newer", latest: "2.1.0", offer: "2.1.0", hint: "command" };
  }
};

class Source extends FakeDataSource {
  override async machines(): Promise<Machine[]> {
    const checks = param("checks", "on");
    const second = param("second", "0") === "1";
    return (await super.machines()).map(machine => {
      if (machine.id === "mac-mini") {
        return {
          ...machine, inventorySeq: 1,
          terminalPolicy: { mode: param("policy", "account") as "account" | "disabled", revision: 1, localOverride: null },
          ...(checks !== "none" && { runtimeUpdateChecks: { v: 1 as const, enabled: checks === "on", revision: 1, localOff: checks === "operator" } }),
          runtimes: [{ id: "claude" as const, version: "2.0.0", login: "logged_in" as const, accountCount: 1, limits: [], healthy: true,
            ...(checks === "on" && { update: update() }) }],
        };
      }
      if (second && machine.id === "dev-vm") {
        return {
          ...machine, online: true, inventorySeq: 1,
          runtimeUpdateChecks: { v: 1 as const, enabled: false, revision: 1, localOff: false },
          runtimes: [{ id: "claude" as const, version: "2.0.0", login: "logged_in" as const, accountCount: 1, limits: [], healthy: true }],
        };
      }
      return machine;
    });
  }
  override async threads() {
    return (await super.threads()).map(thread => thread.id === "t-pay"
      ? { ...thread, location: { ...thread.location, projectId: "prj_pay" } } : thread);
  }
}

mount(() => {
  const source = new Source();
  const calls = signal<string[]>([]);
  const inputs = signal(0);
  const closed = signal(false);
  const base = source.terminalTransport;
  const failure = host.params.error as Parameters<Parameters<ReturnType<TerminalTransport["open"]>["onError"]>[0]>[0] | undefined;
  const terminalTransport: TerminalTransport = { open: request => {
    const handle = base.open(request);
    return { ...handle, input: bytes => { inputs.update(count => count + 1); return handle.input(bytes); },
      ...(failure && { onState: () => () => {}, onError: callback => { queueMicrotask(() => callback(failure)); return () => {}; } }) };
  } };
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async setRuntimeUpdateChecks(machine, enabled, ifRevision) {
      calls.update(list => [...list, `call ${JSON.stringify({ op: "runtime_update_checks_set", machine, enabled, ifRevision })}`]);
    },
  };
  Object.assign(source, { commandActions, terminalTransport });
  const store = createStore(source);
  void store.load().then(() => {
    store.registeredProjects.set(param("projects", "1") === "0" ? [] : [
      { id: "prj_pay", name: "pay-gateway", machineId: "mac-mini", remote: null, branch: null, lastUsedAt: null, runtimes: [] },
    ]);
  });
  keymap.bind({ "alt+g": () => store.machines.set(store.machines().map(machine =>
    machine.id === "mac-mini" ? { ...machine, online: false } : machine)), "alt+s": () => closed.set(false) }, { when: "always" });
  cleanup(() => store.dispose());
  const nav = createMobileNav();
  const selectedRuntime = () => {
    const route = nav.stack.routes().at(-1);
    return route?.kind === "runtime" ? route.runtime : undefined;
  };
  const env = { store, nav, bottomInset: () => 0, now: Date.now };
  const page = param("page", "machines");
  return <View class="flex-1 bg-background">
    <If when={!closed()} else={<If when={store.terminalOpen()}><TerminalDock store={store} /></If>}>
      <If when={page === "mobile"} else={<SettingsPage store={store} close={() => closed.set(true)}
        initialPage={page === "runtimes" ? "runtimes" : "machines"} initialMachine="mac-mini" />}>
        <If when={selectedRuntime()} else={<MachineScreen env={env} id="mac-mini" />}>{runtime =>
          <RuntimeScreen env={env} id="mac-mini" runtime={runtime()} />}</If>
      </If>
    </If>
    <Text testID="inputs">{`input ${inputs()}`}</Text>
    <Each of={calls()}>{entry => <Text testID="call">{entry()}</Text>}</Each>
  </View>;
});
