// The iPhone shell for the composer's tests: the production `Desktop` host (the iOS branch mounts `MobileShell`) on the fake source with the
// machine inventory the model sheet reads (Claude Code and Codex with their catalogs), the thread settings and runtime switch ports a
// signed source has, and a log of what reached them. Params: `switch=0` (the source has no runtime switch), `settings=0` (no settings
// port), `fail=1` (both ports reject), `efforts=none|one`, `fast=0`, `claudeFast=1` (the Claude models offer fast output too), `models=long`, `catalog=none` (the Claude catalog is empty), `only=codex` (the machine has no other runtime), `down=codex|dsh`
// (that runtime's probe failed; `dsh` adds a third, failing runtime), `tokens=<n>`, `cap=<mode>`, `next=1` (the Codex thread has a next-turn effort), `shell=bare` (the phone shell without `Desktop`), `gate=off` (`runtimeSwitchGate.enabled = false`),
// `dsh=offered|outdated` (a healthy DSH runtime whose row lists its execution profile, or an earlier writer's row without it).
import type { ModelEffort, RuntimeModel, RuntimeSummary } from "@bosun/identity";
import { host, keymap, mount, signal, Text } from "nsh";
import { Desktop } from "../Desktop";
import { runtimeSwitchGate } from "../src/threadPicker";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { PermissionMode } from "../src/data/permissions";
import type { Machine } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { rectsOf } from "../src/ui/measure";
import { TouchProbe } from "./touchProbe";

const levels: ModelEffort[] = ["low", "medium", "high", "xhigh"];

/** `models=long`: 25 Claude models with the thread's own (Opus) last, so the list has to scroll to show the selected one. */
const claude: [string, string][] = host.params.models === "long"
  ? [...Array.from({ length: 24 }, (_, i): [string, string] => [`m-${i}`, `Claude ${String(i + 1).padStart(2, "0")}`]), ["Opus", "Opus 5.5"]]
  : [["Opus", "Opus 5.5"], ["sonnet", "Sonnet 5.5"], ["fable", "Fable 5.2"], ["haiku", "Haiku 5.5"]];

class Source extends FakeDataSource {
  readonly calls = signal<string[]>([]);
  private log(line: string) { this.calls.update((all) => [...all, line]); }

  override async machines(): Promise<Machine[]> {
    const efforts: ModelEffort[] | undefined = host.params.efforts === "none" ? undefined : host.params.efforts === "one" ? ["medium"] : levels;
    const fast = host.params.fast !== "0";
    const models = (ids: [string, string][], withFast: boolean): RuntimeModel[] => ids.map(([id, label]) => ({
      id, label, ...(efforts && { efforts, defaultEffort: efforts.includes("high") ? "high" : efforts[0] }), ...(withFast && fast && { fast: true }),
    }));
    const runtime = (id: RuntimeSummary["id"], modelList: RuntimeModel[], healthy = true): RuntimeSummary => ({
      id, version: "fixture", login: "logged_in", accountCount: 1, healthy, limits: [], models: modelList,
    });
    // The fake threads name their model as "Opus" and "GPT-5": the catalogs list those ids, so a thread's model is found in them.
    // `only=codex`: the machine has just the one runtime, so there is nothing to switch to.
    const installed = host.params.only === "codex" ? ["codex"] : ["claude", "codex", ...(host.params.down === "dsh" || host.params.dsh ? ["dsh"] : [])];
    return (await super.machines()).map((machine) => !machine.online ? machine : {
      ...machine,
      runtimes: ([
        runtime("claude", host.params.catalog === "none" ? [] : models(claude, host.params.claudeFast === "1")),
        runtime("codex", models([["GPT-5", "GPT-6.2 Sol"], ["astra", "GPT-6.2 Astra"], ["luna", "GPT-6 Luna"]], true), host.params.down !== "codex"),
        ...(host.params.down === "dsh" ? [runtime("dsh", models([["dsh-1", "DSH 1"]], false), false)] : []),
        ...(host.params.dsh ? [{ ...runtime("dsh", models([["dsh-1", "DSH 1"]], false)),
          ...(host.params.dsh === "offered" && { profiles: ["dsh_native_default" as const] }) }] : []),
      ] as RuntimeSummary[]).filter((entry) => installed.includes(entry.id)),
    });
  }

  override async setThreadSettings(thread: string, settings: { model?: string; effort?: string; fast?: boolean }) {
    this.log(`settings:${JSON.stringify(settings)}`);
    if (host.params.fail) throw new Error("rejected");
    return super.setThreadSettings(thread, settings);
  }
}

mount(() => {
  const frames = signal("");
  if (host.params.measure) {
    let revision = 0;
    keymap.bind("f9", async () => frames.set(`frames:${++revision}:${JSON.stringify(await rectsOf("desk:"))}`), { when: "always" });
  }
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const cap = host.params.cap as PermissionMode | undefined;
  if (cap) for (const machine of ["mac-mini", "dev-vm", "mbp"]) permissions.setCaps(machine, { ...permissions.caps(machine, "claude")!, cap });
  const source = new Source({ connectDelayMs: 0, tokensPerSecond: Number(host.params.tokens ?? 40), permissions });
  // `next=1`: the Codex thread's writer has acknowledged a lower effort for its next turn.
  if (host.params.next) source.reportSummary("t-sync", { writerSettings: { record: "header:0", current: { runtime: "Codex", model: "GPT-5", effort: "high" }, nextTurn: { runtime: "Codex", model: "GPT-5", effort: "low" } } });
  if (host.params.epochChange) {
    keymap.bind({ "alt+v": () => source.reportSummary("t-sync", { runtimeEpoch: 2 }) }, { when: "always" });
  }
  // `gate=off`: the one condition that removes 换 agent from both hosts.
  if (host.params.gate === "off") runtimeSwitchGate.enabled = false;
  if (host.params.settings === "0") (source as { setThreadSettings?: unknown }).setThreadSettings = undefined;
  if (host.params.switch !== "0") {
    Object.assign(source, {
      switchThreadRuntime: async (thread: string, epoch: number, runtime: string, settings?: unknown, profile?: string) => {
        source.calls.update((all) => [...all, `switch:${JSON.stringify({ thread, epoch, runtime, settings, profile })}`]);
        if (host.params.fail) throw new Error("rejected");
      },
    });
  }
  // `shell=bare`: the phone shell without `Desktop` around it (the touch probe of the 44pt test needs the shell to be the window's own content).
  const bare = host.params.shell === "bare" ? createStore(source) : null;
  if (bare) void bare.load();
  return (
    <>
      {bare ? <MobileShell store={bare} projectSource={new FakeProjectSource()} /> : <Desktop source={source} projectSource={new FakeProjectSource()} fixture />}
      <TouchProbe />
      <If when={host.params.measure}><Text class="absolute opacity-0">{frames()}</Text></If>
      <Text testID="calls" class="absolute opacity-0">{source.calls().join("\n")}</Text>
    </>
  );
});
