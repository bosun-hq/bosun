// The model, reasoning effort and runtime of a thread, as every composer decides them: which models and efforts are offered, what is
// selected, what applies from the next turn (the `下一轮` rule), when a runtime change must be confirmed, and why a change is not
// possible. Pure and nsh-free: the desktop's `Composer` / `ModelPicker`, the phone's composer and the phone's one model sheet (new
// thread and open thread) all read this, so the rules exist once. The choice rules themselves stay in `models.ts`.
import type { Machine, Runtime } from "./data/types";
import { canChooseRuntimeDefault, choiceLabel, choiceParts, chooseModel, installedRuntimes, isValidChoice, modelCatalogLoading, runtimeCatalogs, withDefaultEffort, type ModelCatalog, type ModelChoice, type ModelOption } from "./models";
import { switchProfile, type SwitchProfile } from "./data/native-profiles";
import { runtimeTitle } from "./data/runtime-labels";
import { runtimeShort } from "./data/runtime-registry";

/** "Claude Code" → "Claude": the boards name a runtime by its product, not by its binary. */
export { runtimeShort };

/** THE ONE CONDITION that decides whether a runtime change is offered at all, on the desktop's composer and the phone's sheet alike: both read
 * `ThreadPicker.runtimeSwitch`, which is false whenever this is. Set `enabled: false` (or change this line) to take 换 agent out of both. */
export const runtimeSwitchGate = { enabled: true };

/** Why 换 agent is not offered right now although the source and machine could do it: the writer refuses a change while a turn, a request
 * waiting for the person or a dispatch is in progress (`busy`, §10.3), so it is not offered then. One line, on both hosts. */
export const SWITCH_BUSY_REASON = "这一轮结束后才能换 agent。";

/** Why it is not offered right after a switch: the writer's signed header with the new runtime (and its epoch) has not arrived yet, and a
 * second switch would carry the old epoch. */
export const SWITCH_PENDING_REASON = "换 agent 还在生效，稍后再换。";

export type ThreadPickerInput = {
  machine: Pick<Machine, "name" | "online" | "presenceUnknown" | "runtimes" | "inventorySeq" | "machineSettings" | "taskProfileChildren"> | null | undefined;
  discoveryPending?: boolean;
  /** The runtime and model the thread's location reports: the fallback while its settings are not known. */
  location: { runtime: Runtime; model?: string };
  /** The thread's title, for the consent a switch to a profile runtime shows. */
  thread?: string;
  contextKey?: string;
  /** The thread's writer settings: what runs now, and what an acknowledged change applies from the next turn. */
  settings: { value?: ModelChoice | undefined; nextTurn?: ModelChoice | undefined };
  /** A turn is running (the store's `generating`). */
  running: boolean;
  /** The source can change the thread's settings and the thread is open for it (the store's `canChangeSettings`). */
  canChange: boolean;
  /** The source can switch the thread's runtime now (the store's `canSwitchRuntime`). */
  canSwitchRuntime?: boolean;
  /** The source can switch runtimes but the thread is not idle (the store's `runtimeSwitchBusy`). */
  switchBusy?: boolean;
  /** A switch was accepted and the thread's header does not show it yet (the store's `runtimeSwitchPending`). */
  switchPending?: boolean;
};

export type ThreadPicker = {
  catalogs: ModelCatalog[];
  loading?: boolean;
  /** What the thread runs now (the acknowledged settings), with the default effort a model lists. */
  current: ModelChoice;
  /** What the picker shows as chosen: the acknowledged next-turn settings when there are any, else `current`. */
  shown: ModelChoice;
  nextTurn: ModelChoice | undefined;
  running: boolean;
  /** The picker takes a choice. A thread whose source cannot change settings shows its model as plain text instead. */
  interactive: boolean;
  /** Why a change is not possible right now (the machine is offline); null while it is possible or has no control at all. */
  reason: string | null;
  /** Another runtime can be chosen. In a thread: the source can switch, the machine has another usable runtime, nothing blocks. */
  runtimeSwitch: boolean;
  /** Why 换 agent is not offered now though it could be (a turn is running); null otherwise. */
  switchReason: string | null;
  /** Choosing another runtime asks first (a thread hands its context to a new session); a new thread just takes it. */
  confirmsRuntime: boolean;
  /** The machine's name, for texts and for a pending confirmation's identity. */
  machineName: string;
  /** The writer's verified inventory, for what a switch to a profile runtime asks (absent in a new thread). */
  machine?: Machine | null;
  /** The thread's title, for that consent. */
  thread?: string;
  contextKey?: string;
};

/** The one sentence for a change the machine cannot take now: what is not possible, and that messages still go. */
export const offlineReason = (machineName: string) => `${machineName} 离线，上线后才能换模型。消息会在它上线后送达。`;

export function threadPicker(input: ThreadPickerInput): ThreadPicker {
  const machine = input.machine as Machine | null | undefined;
  const machineName = machine?.name ?? "目标机器";
  const offline = !!machine && !machine.online && !machine.presenceUnknown;
  const reason = input.canChange && offline ? offlineReason(machineName) : null;
  const interactive = input.canChange && !reason;
  // Only offer a switch to another usable runtime.
  const others = machine ? installedRuntimes(machine).filter((runtime) => runtime !== input.location.runtime) : [];
  const possible = runtimeSwitchGate.enabled && interactive && others.length > 0;
  const runtimeSwitch = possible && !!input.canSwitchRuntime;
  const switchReason = !possible || runtimeSwitch ? null : input.switchPending ? SWITCH_PENDING_REASON : input.switchBusy ? SWITCH_BUSY_REASON : null;
  const catalogs = runtimeCatalogs(machine, runtimeSwitch ? [input.location.runtime, ...others] : [input.location.runtime], input.discoveryPending);
  const value = input.settings.value ?? { runtime: input.location.runtime, model: input.location.model };
  // Thread settings describe the writer's actual selection, even if the catalog has changed.
  const threadChoice = (choice: ModelChoice) => choice.effort !== undefined ? choice : withDefaultEffort(catalogs, choice, true);
  const current = threadChoice(value);
  const shown = threadChoice(input.settings.nextTurn ?? value);
  return { catalogs, loading: modelCatalogLoading(machine, input.discoveryPending ?? false),
    current, shown, nextTurn: input.settings.nextTurn, running: input.running, interactive, reason, runtimeSwitch,
    switchReason, confirmsRuntime: true, machineName, machine: machine ?? null, ...(input.thread !== undefined && { thread: input.thread }),
    ...(input.contextKey !== undefined && { contextKey: input.contextKey }) };
}

/** The picker of a thread that does not exist yet: the machine's catalogs and the remembered choice. Every runtime of the project is
 * listed (one it cannot run says why); choosing another runtime takes effect at once, with nothing to confirm. */
export function newThreadPicker(input: { catalogs: ModelCatalog[]; choice: ModelChoice; machineName: string; loading?: boolean }): ThreadPicker {
  const choice = withDefaultEffort(input.catalogs, input.choice);
  return { catalogs: input.catalogs, loading: input.loading ?? false, current: choice, shown: choice,
    nextTurn: undefined, running: false, interactive: true, reason: null,
    runtimeSwitch: input.catalogs.length > 1, switchReason: null, confirmsRuntime: false, machineName: input.machineName };
}

/** `下一轮 ` before the model while a turn runs and a change waits for the next one (the board's rule, also the phone's label). */
export const nextTurnPrefix = (picker: Pick<ThreadPicker, "running" | "nextTurn">) => picker.running && picker.nextTurn ? "下一轮 " : "";

/** Keep the writer's signed selection for validation, including while a runtime is hidden. */
export const visibleSelection = (picker: ThreadPicker) =>
  picker.catalogs.some(c => c.runtime === picker.shown.runtime);
const missingLabel = (picker: ThreadPicker) => picker.loading ? "正在读取模型…" : "选择模型";

/** The model button's text: `下一轮 Opus 5.5 高`. */
export const pickerLabel = (picker: ThreadPicker) => !visibleSelection(picker) ? missingLabel(picker) :
  `${nextTurnPrefix(picker)}${choiceLabel(picker.shown, picker.catalogs, " ", picker.confirmsRuntime)}`;

/** The two halves of the button's text, the model's name (with the next-turn prefix) and the effort beside it. */
export function pickerParts(picker: ThreadPicker): { name: string; effort?: string } {
  if (!visibleSelection(picker)) return { name: missingLabel(picker) };
  const parts = choiceParts(picker.shown, picker.catalogs, picker.confirmsRuntime);
  return { name: `${nextTurnPrefix(picker)}${parts.name}`, ...(parts.effort ? { effort: parts.effort } : {}) };
}

/** What choosing `choice` does: apply it (the next turn's settings), ask first (a runtime change hands the context to a new session),
 * or nothing (not interactive, a choice the catalogs do not offer, another runtime where none can be chosen). */
export type Selection = { kind: "apply" } | { kind: "confirm"; confirmation: SwitchConfirmation } | { kind: "refuse" };

export function decideSelection(picker: ThreadPicker, choice: ModelChoice, field?: "fast"): Selection {
  const { effort: _effort, ...withoutEffort } = choice;
  if (!picker.interactive || !isValidChoice(picker.catalogs, picker.confirmsRuntime && field === "fast" ? withoutEffort : choice)) {
    return { kind: "refuse" };
  }
  if (!choice.model && !canChooseRuntimeDefault(picker.catalogs.find(c => c.runtime === choice.runtime),
    picker.current.runtime, !picker.confirmsRuntime, picker.runtimeSwitch)) return { kind: "refuse" };
  if (choice.runtime === picker.current.runtime) return { kind: "apply" };
  if (!picker.runtimeSwitch) return { kind: "refuse" };
  return picker.confirmsRuntime ? { kind: "confirm", confirmation: switchConfirmation(picker, choice) } : { kind: "apply" };
}

/** What the runtime-change confirmation says. No source supplies a handoff preview yet (the desktop's dialog shows none either), so
 * nothing is estimated or listed as 交接内容. */
export type SwitchConfirmation = {
  choice: ModelChoice;
  /** The runtime the thread has now: a confirmation is stale once it is another. */
  from: Runtime;
  contextKey?: string;
  machine: string;
  title: string;
  body: string;
  /** The new model with its effort: `Opus 5.5 · 高`. */
  newModel: string;
  /** The new model's name alone. */
  newName: string;
  /** A switch to a runtime that runs only under a profile: the consent sheet and the profile its confirm signs, or why it cannot be
   * confirmed now. */
  profile?: SwitchProfile;
};

/** The confirmation's title and sentence for a switch to `runtime`: the desktop's dialog and the phone's level 3 say the same, and only what
 * the writer really hands over (apps/bosund/src/session-context.ts, within 16,000 input tokens): the conversation text, and short summaries
 * of changed file paths (up to 12), open plan steps, command exit statuses and tool names, plus the workspace state; no reasoning, raw tool
 * output or attachment bodies. It does NOT say "new session": a runtime that already has a saved session for the thread is resumed and gets
 * only what it missed (thread.ts `switchRuntime` looks the saved session up, `startWithHandoff` sends the delta), and the client cannot know
 * which case it is, so one wording is true for both. Requests waiting on the old runtime are cancelled, but the switch is never offered while
 * anything waits, so that is not said. */
export const switchCopy = (runtime: string) => ({
  title: `切换到 ${runtime}?`,
  body: `${runtime} 会从下一条消息接手，收到对话文字和工作区状态的摘要（有长度上限），包括改过的文件名、未完成的计划步骤、命令的退出状态和工具名称。思考过程、工具输出和附件不会交过去。`,
});

export function switchConfirmation(picker: ThreadPicker, choice: ModelChoice): SwitchConfirmation {
  return {
    choice, from: picker.current.runtime, machine: picker.machineName,
    ...(picker.contextKey !== undefined && { contextKey: picker.contextKey }),
    ...switchCopy(choice.runtime),
    newModel: choiceLabel(choice, picker.catalogs, " · "),
    newName: choiceParts(choice, picker.catalogs).name,
    ...profileOf(picker, choice),
  };
}

/** The consent a switch to `choice` shows, read from the picker's own machine and thread. */
function profileOf(picker: ThreadPicker, choice: ModelChoice): { profile?: SwitchProfile } {
  const profile = switchProfile(picker.machine, choice.runtime, picker.thread ?? "这个线程", picker.current.runtime);
  return profile ? { profile } : {};
}

/** The profile a confirmed switch signs: undefined for a runtime that needs none; it throws for one that cannot be confirmed now. */
export function confirmedProfile(confirmation: SwitchConfirmation) {
  const profile = confirmation.profile;
  if (!profile) return undefined;
  if ("blocked" in profile) throw new Error(profile.blocked);
  return profile.profile;
}

/** A confirmation still holds when the machine, the runtime the thread has and the catalogs still allow its choice: it is never
 * applied against a target or a model catalog that changed while it was open. */
export function confirmationValid(confirmation: SwitchConfirmation, picker: ThreadPicker): boolean {
  return confirmation.contextKey === picker.contextKey && confirmation.machine === picker.machineName && confirmation.from === picker.current.runtime
    && decideSelection(picker, confirmation.choice).kind === "confirm";
}

/** What a failed change says: the sheet keeps the old choice and the thread's settings are unchanged. */
export const CHANGE_FAILED = "无法切换模型，请重试。当前设置未改变。";

/** Level 1 of the sheet: the current model, the effort stops, fast output, and the next-turn footnote. */
export type LevelOne = {
  runtime: Runtime;
  runtimeLabel: string;
  /** The model's name from its catalog (a runtime's default when none is chosen). */
  name: string;
  /** The model row opens the list; false where nothing can be changed. */
  canPick: boolean;
  /** One stop per effort the model's catalog lists, in its order: no stop is added or assumed. */
  efforts: { id: string; label: string }[];
  /** The index of the shown effort in `efforts`; -1 when the shown choice has none of them. */
  effort: number;
  fast: { on: boolean } | null;
  /** The settings change applies to the next message while a turn runs. */
  footnote: string | null;
  /** The card of effort and fast output has nothing to show. */
  empty: boolean;
};

export function levelOne(picker: ThreadPicker): LevelOne {
  const catalog = picker.catalogs.find((c) => c.runtime === picker.shown.runtime);
  const model = catalog?.models.find((m) => m.id === picker.shown.model);
  const efforts = model?.efforts ?? [];
  const waiting = picker.running && !!picker.nextTurn;
  const fast = model?.fastOutput ? { on: !!picker.shown.fast } : null;
  return {
    runtime: picker.shown.runtime, runtimeLabel: catalog ? runtimeShort(picker.shown.runtime) : "",
    name: catalog ? choiceParts(picker.shown, picker.catalogs).name : missingLabel(picker),
    canPick: picker.interactive,
    efforts: efforts.map((e) => ({ id: e.id, label: e.label })),
    effort: efforts.findIndex((e) => e.id === picker.shown.effort),
    fast,
    footnote: waiting ? "从下一条消息开始用，正在跑的这一轮不变" : null,
    empty: efforts.length === 0 && !fast,
  };
}

/** The choice that sets the effort `id` on the shown model (an explicit effort: it is kept as a preference). */
export const withEffort = (picker: ThreadPicker, id: string): ModelChoice => ({ ...picker.shown, effort: id });
export const withFast = (picker: ThreadPicker, on: boolean): ModelChoice => ({ ...picker.shown, fast: on });

/** Level 2 of the sheet: one group per runtime (only the thread's own where the runtime cannot be switched). */
export type Group = {
  runtime: Runtime;
  label: string;
  /** The runtime cannot take a turn: it stays listed, says why, and none of its models can be chosen. */
  disabled: boolean;
  loading?: boolean;
  reason: string | null;
  models: { id: string; name: string; selected: boolean; choice: ModelChoice }[];
  /** A catalog with no models: the machine reports none yet. 使用默认模型 takes the runtime's own default, where it can be expressed. */
  useDefault: { choice: ModelChoice; allowed: boolean } | null;
};

export function levelTwo(picker: ThreadPicker): Group[] {
  const own = picker.current.runtime;
  return picker.catalogs.filter((c) => picker.runtimeSwitch || c.runtime === own).map((c): Group => {
    const disabled = !picker.interactive || !!c.disabled;
    return {
      runtime: c.runtime, label: runtimeTitle(runtimeShort(c.runtime)), disabled, ...(c.loading && { loading: true }),
      reason: c.disabled ? (c.unavailable ?? `${runtimeShort(c.runtime)} 在这台机器上不可用`) : (c.unavailable ?? null),
      models: c.models.map((m: ModelOption) => ({
        id: m.id, name: m.name, selected: c.runtime === picker.shown.runtime && m.id === picker.shown.model,
        choice: chooseModel(c, m, picker.shown, picker.confirmsRuntime),
      })),
      useDefault: !c.loading && c.models.length === 0
        ? { choice: { runtime: c.runtime }, allowed: !disabled &&
          canChooseRuntimeDefault(c, own, !picker.confirmsRuntime, picker.runtimeSwitch) } : null,
    };
  });
}
