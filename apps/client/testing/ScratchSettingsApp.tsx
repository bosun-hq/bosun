import { cleanup, host, mount, signal, Text, View } from "nsh";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import { scratchRemoveFailure, type ScratchDirectory, type ScratchRemoveOutcome, type ScratchSource } from "../src/data/scratch";
import { FakeDataSource } from "./fixtures/fake";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage } from "../src/ui/settings/SettingsPage";

// Synthetic scratch directories (§5.2.2) for the 机器 settings page. Params:
//   machine   the machine page to open (default mac-mini)
//   ops=none  this client cannot sign the scratch commands (the section must not be drawn)
//   empty=1   mac-mini reports no directories
//   listFail=1 the list command fails
//   outcomes  comma list of what successive removals answer: removed | busy | unknown | expired | unsupported | notsent |
//             invalid | paused | garbled
//   delay     milliseconds a removal stays in flight
//   settle=N  a `removing` row is gone from mac-mini's Nth list on
//   slow=ID   that machine's list takes a second to answer
//   quiet=1   no call log on screen (screenshots)
// The fixture cannot prove a deadline is fresh (the port does not carry it): tests/integration/client-scratch.test.ts does.
const MB = 1024 * 1024;
const unavailable = async () => { throw new Error("Unavailable in the scratch fixture"); };
const log = signal("");
let logText = "";
const note = (entry: string) => { logText += entry; log.set(logText); };
const machines = (): Machine[] => [
  { id: "mac-mini", name: "Mac mini", os: "macOS", online: true, lastSeen: "刚刚", scratchDirectoryManagement: true },
  { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚" },
  { id: "macbook", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", scratchDirectoryManagement: true },
  { id: "studio", name: "Studio", os: "macOS", online: true, lastSeen: "刚刚", scratchDirectoryManagement: true },
];
const initial = (): Record<string, ScratchDirectory[]> => ({
  "mac-mini": host.params.empty ? [] : [
    { thread: "t-pay", bytes: 12 * MB, state: "idle" },
    { thread: "t-berth", bytes: 1_073_741_824, state: "idle" },
    { thread: "t-release", bytes: 48 * MB, state: "busy" },
    { thread: "thr_unsynced", bytes: null, state: "removing" },
  ],
  studio: [{ thread: "thr_studio", bytes: 3 * MB, state: "idle" }],
});

mount(() => {
  const rows = initial();
  let lists = 0;
  const outcomes = String(host.params.outcomes ?? "removed").split(",");
  const settle = Number(host.params.settle ?? 0);
  const scratch: ScratchSource = {
    async list(machine) {
      lists += 1;
      note(`list:${machine};`);
      if (host.params.slow === machine) await new Promise(resolve => setTimeout(resolve, 1000));
      if (host.params.listFail) throw new Error("list failed");
      if (settle && lists >= settle && machine === "mac-mini") rows[machine] = rows[machine]!.filter(row => row.state !== "removing");
      return (rows[machine] ?? []).map(row => ({ ...row }));
    },
    async remove(machine, thread) {
      note(`remove:${machine}:${thread};`);
      if (host.params.delay) await new Promise(resolve => setTimeout(resolve, Number(host.params.delay)));
      const answer = outcomes.length > 1 ? outcomes.shift()! : outcomes[0]!;
      if (answer === "removed") { rows[machine] = (rows[machine] ?? []).filter(row => row.thread !== thread); return { kind: "removed" } as ScratchRemoveOutcome; }
      const rejected = (reason: string) => scratchRemoveFailure({ result: { outcome: "rejected", reason } });
      if (answer === "busy") return rejected("busy");
      if (answer === "expired") return rejected("expired");
      if (answer === "unsupported") return rejected("unsupported_op");
      if (answer === "invalid") return rejected("invalid");
      if (answer === "notsent") return scratchRemoveFailure({ code: "not_sent" }, true);
      if (answer === "paused") return scratchRemoveFailure({ code: "fork" }, false);
      // A reply that cannot be read after the command was signed (the client throws `invalid` from its parser).
      if (answer === "garbled") return scratchRemoveFailure({ code: "invalid" }, true);
      return scratchRemoveFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } });
    },
  };
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    ...(host.params.ops === "none" ? {} : { scratch }),
  };
  const source = Object.assign(new FakeDataSource(), { commandActions });
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  void store.load().then(() => store.machines.set(machines()));
  cleanup(() => store.dispose());
  return <View class="flex-1 bg-background">
    <SettingsPage store={store} close={() => {}} initialPage="projects"
      initialMachine={typeof host.params.machine === "string" ? host.params.machine : "mac-mini"} />
    <If when={!host.params.quiet}><Text testID="scratch-log">{log()}</Text></If>
  </View>;
});
