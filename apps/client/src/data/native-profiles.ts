// Native-mediated execution profiles (§§5.3, 8.4, 8.6, 10.5): a runtime that decides by itself which of its actions ask for
// permission (DSH, Antigravity) runs only under a named profile that a client device signs for. This module holds every rule the
// client applies to them and every sentence it says about them: when such a runtime is offered for a new thread or a switch, what a thread's
// header says about its profile, the confirmation that records a profile on an older thread (adoption), what a spawn approval
// card, an incoming task request and a task card carry, what the policy editor and the delegation picker may offer, and the
// words for each refusal. Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-profiles; the desktop
// and the phone read this one module.
//
// Three rules hold everywhere:
//  - A profile is offered only where the verified inventory of the machine that would execute it advertises it. The writer
//    decides; the client never offers what the writer did not advertise.
//  - Nothing is signed for a profile this client does not know, or for a record whose profile is malformed: the card stays,
//    its approve control does not.
//  - The consent text is shown every time before a signature that names a profile. There is no "don't ask again".
import {
  headerProfileState, isChildProfile, isImplementedProfile, isProfileId, PROFILE_RUNTIMES, runtimeProfile,
  type ProfileId, type TaskProfilePolicy,
} from "@bosun/protocol";
import { peerDecision } from "./machine-settings";
import type { Machine } from "./types";

export type { ProfileId };

/** DSH threads and DSH subtasks. */
export const DSH_PROFILE: ProfileId = "dsh_native_default";
export const DSH_RUNTIME = "dsh";
/** Antigravity threads only: never a subtask, and no thread runs Antigravity without it. Experimental. */
export const AGY_PROFILE: ProfileId = "agy_native_default";
export const AGY_RUNTIME = "agy";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";

// ---- Names and the consent statement --------------------------------------------------------------------------------

const PROFILE_NAMES: Readonly<Record<ProfileId, string>> = {
  dsh_native_default: "DSH 执行配置",
  agy_native_default: "Antigravity 执行配置",
};

/** A profile's name as every surface writes it. An id this client does not know has no name and is never printed. */
export function profileName(id: unknown): string | undefined {
  return isProfileId(id) ? PROFILE_NAMES[id] : undefined;
}

/** The runtime label of a profile ("DSH"), for sentences that name the runtime. */
const PROFILE_RUNTIME_LABEL: Readonly<Record<string, string>> = { dsh: "DSH", agy: "Antigravity" };

/**
 * What the DSH profile means, in the words the person reads before every signature that names it: the consent sheet, the
 * adoption confirmation, the source approval card, the incoming request card, the policy switch and the retry confirmation.
 * `machine` is the name of the machine that would run DSH.
 */
export function dshStatement(machine: string): string[] {
  return [
    "DSH 自行决定哪些操作要先问你。它发来的每个请求，Bosun 都显示为一张一次性的审批卡片，只对那一次操作有效；Bosun 从不替你作答。",
    "DSH 不经询问就执行的操作，Bosun 不做核实；DSH 会不经询问执行哪些操作，也还没有测量过。",
    `你批准的命令以 ${machine} 上运行 Bosun 的系统用户的权限执行。`,
    `只要 ${machine} 上有适用的 Bosun 权限规则，DSH 就不会运行：这些规则无法用在 DSH 上。`,
  ];
}

/** A one-line summary of the statement, for places that link to the full text (the thread chip's explainer). */
export const DSH_SUMMARY = "DSH 自行决定哪些操作要先问你；Bosun 只能审批它发来的请求，不核实它不经询问执行的操作。";

/**
 * What the Antigravity profile means, read before every signature that names it: the consent sheet of a new thread or a switch,
 * and the adoption confirmation. `machine` is the name of the machine that would run Antigravity. `relaysQuestions` is that
 * machine saying it relays the CLI's questions (`machineRelaysQuestions`).
 */
export function agyStatement(machine: string, relaysQuestions = false): string[] {
  return [
    "Antigravity 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。例如它认为安全的命令、读取项目里的文件、网页搜索、它的规划步骤和它自己的子智能体，都可能不经询问就运行。",
    "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
    "如果 Antigravity 报告某个操作与你批准的不一致，或者某个它询问过的操作没有得到批准就完成了、被拒绝后到回合结束时仍被报告为运行中，Bosun 会停用这个版本。Bosun 只能依据 Antigravity 的报告判断，发现时操作可能已经发生。",
    `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的全部权限运行。`,
    "你的提示词和项目内容会发送到 Antigravity 的模型和搜索服务，包括它提供的非 Google 模型。它的对话记录由 CLI 保存在 Bosun 之外，Bosun 无法删除。",
    ...(relaysQuestions ? ["Antigravity 的提问会以提问卡发给你；看起来涉及密码或密钥的提问不会转发。"] : []),
    "Antigravity 是实验性的。",
  ];
}

/** Whether a machine's verified inventory says it relays the questions of a profile's runtime (§11.5). */
export function machineRelaysQuestions(machine: Pick<Machine, "runtimes"> | undefined, profile: ProfileId): boolean {
  return !!machine?.runtimes?.some(row => row.id === PROFILE_RUNTIMES[profile] && row.relaysQuestions === true);
}

/** The statement of a profile, for the sentences every profile shares (consent, explainer, adoption). */
export function profileStatement(profile: ProfileId, machine: string, relaysQuestions = false): string[] {
  return profile === AGY_PROFILE ? agyStatement(machine, relaysQuestions) : dshStatement(machine);
}

/** The runtime label of a profile ("DSH", "Antigravity"). */
const profileRuntimeLabel = (profile: ProfileId) => PROFILE_RUNTIME_LABEL[PROFILE_RUNTIMES[profile]] ?? PROFILE_RUNTIMES[profile];

// ---- Offering a profile runtime (new thread, scratch thread, switch, adoption) ----------------------------------------

export type ProfileOffer =
  | { offered: true; profile: ProfileId }
  | { offered: false; reason: string };

/** Whether the writer's verified inventory shows it knows execution profiles at all. */
function profileAware(machine: Pick<Machine, "runtimes" | "taskProfileChildren">): boolean {
  return machine.taskProfileChildren === true || (machine.runtimes ?? []).some(row => (row.profiles?.length ?? 0) > 0);
}

export const offerReasons = {
  outdated: (machine: string, runtime: string) => `${machine} 上的 Bosun 需要更新后才能使用 ${runtime}。`,
  disabled: (machine: string, runtime: string) => `${machine} 已关闭 ${runtime} 执行配置，现在不能用 ${runtime}。`,
  unsupported: (runtime: string) => `这个客户端版本不支持 ${runtime} 的执行配置。`,
} as const;

/**
 * The offer for a runtime that runs only under a profile, on one writer: offered when that writer's verified runtime row lists
 * the runtime's profile; otherwise one line saying why. Undefined for a runtime that needs no profile (Claude Code, Codex).
 * `runtime` is the wire id ("dsh").
 */
export function profileOffer(machine: Pick<Machine, "name" | "runtimes" | "taskProfileChildren">, runtime: string): ProfileOffer | undefined {
  const profile = runtimeProfile(runtime);
  if (profile === undefined) return undefined;
  const label = PROFILE_RUNTIME_LABEL[runtime] ?? runtime;
  if (!isImplementedProfile(profile)) return { offered: false, reason: offerReasons.unsupported(label) };
  const row = machine.runtimes?.find(entry => entry.id === runtime);
  // Antigravity says why its CLI cannot run (not installed, signed out, too old, stopped) before anything about the profile.
  const blocked = runtime === AGY_RUNTIME ? agyRowBlock(row, machine.name) : undefined;
  if (blocked) return { offered: false, reason: blocked };
  if (row?.profiles?.includes(profile)) return { offered: true, profile };
  return { offered: false, reason: profileAware(machine) ? offerReasons.disabled(machine.name, label) : offerReasons.outdated(machine.name, label) };
}

/** The wire id of a runtime label ("DSH" → "dsh"); labels this module does not know map to themselves. */
export function runtimeWireId(label: string): string {
  return label === "Claude Code" ? "claude" : label === "Codex" ? "codex" : label === "DSH" ? "dsh" : label === "Antigravity" ? "agy" : label;
}

/** The Antigravity CLI version Bosun runs at the least (§10.5); an older one is reported `outdated`. */
export const AGY_MIN_VERSION = "1.5.25";

/** "mac-mini 上", or "这台机器上" where the line sits under the machine's own name (`machine` empty). */
const on = (machine: string) => machine ? `${machine} 上` : "这台机器上";

/** Why the Antigravity CLI on a machine cannot run now, one line each; `notInstalled` is for a machine whose inventory has no row. */
export const agyReasons = {
  notInstalled: (machine: string) => `${on(machine)}没有安装 Antigravity CLI。`,
  signedOut: (machine: string) => `${on(machine)}的 Antigravity CLI 未登录，登录后再用。`,
  outdated: (machine: string) => `${on(machine)}的 Antigravity CLI 版本过旧（需要 ${AGY_MIN_VERSION} 或更新），在终端运行 agy update 后再用。`,
  quarantined: (machine: string) => `Antigravity 报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。${machine ? `${machine} 上的` : "这台机器上的"} Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。`,
  unavailable: (machine: string) => `${on(machine)}的 Antigravity CLI 现在不能使用。`,
} as const;

/**
 * Why the Antigravity row of a verified inventory cannot run, or undefined when nothing in the row stops it (whether the writer
 * advertises the profile is checked after this). A build state this client does not know is read as unavailable. `machine` is the
 * machine's name, or empty where the line is shown under it.
 */
export function agyRowBlock(row: NonNullable<Machine["runtimes"]>[number] | undefined, machine: string): string | undefined {
  if (!row) return agyReasons.notInstalled(machine);
  // Read as a plain string: the writer may report a state this client was not built with.
  const state: string | undefined = row.buildState;
  if (state === "outdated") return agyReasons.outdated(machine);
  if (state === "quarantined" || state === "quarantine_unsaved") return agyReasons.quarantined(machine);
  if (state !== undefined) return agyReasons.unavailable(machine);
  if (row.login === "logged_out") return agyReasons.signedOut(machine);
  if (row.healthy === false) return agyReasons.unavailable(machine);
  return undefined;
}

// ---- The consent sheet ----------------------------------------------------------------------------------------------

export type ConsentPurpose =
  | { kind: "create"; project: string }
  | { kind: "scratch" }
  | { kind: "switch"; thread: string; from: string };

export type ProfileConsentSheet = {
  title: string;
  /** What signing does, in one sentence: where and for which thread. */
  intro: string;
  /** The statement, one fact per line. */
  lines: string[];
  /** Said under the statement: this sheet is shown every time. */
  footer: string;
  confirm: string;
  cancel: string;
};

/**
 * The sheet shown each time a profile runtime (DSH, Antigravity) is picked for a new thread, a scratch thread or a switch. Confirm
 * signs the command with `profile`.
 */
export function consentSheet(profile: ProfileId, machine: string, purpose: ConsentPurpose, relaysQuestions = false): ProfileConsentSheet {
  const runtime = profileRuntimeLabel(profile);
  const name = profileName(profile) ?? "执行配置";
  const intro = purpose.kind === "create" ? `在 ${machine} 上用 ${runtime} 新建线程（项目：${purpose.project}），线程会记录 ${name}。`
    : purpose.kind === "scratch" ? `在 ${machine} 上用 ${runtime} 新建临时线程，线程会记录 ${name}。`
    : `把线程“${purpose.thread}”从 ${purpose.from} 换成 ${runtime}（在 ${machine} 上），线程会记录 ${name}。`;
  return {
    title: profile === AGY_PROFILE ? `使用 ${runtime}（实验性）` : `使用 ${runtime}`,
    intro,
    lines: profileStatement(profile, machine, relaysQuestions),
    footer: `每次选择 ${runtime} 时都会显示这些说明。确认后才会发出，取消则什么都不发送。`,
    confirm: `使用 ${runtime}`,
    cancel: "取消",
  };
}

/** The DSH sheet (`consentSheet` for the DSH profile). */
export function dshConsentSheet(machine: string, purpose: ConsentPurpose): ProfileConsentSheet {
  return consentSheet(DSH_PROFILE, machine, purpose);
}

// ---- A thread's header profile --------------------------------------------------------------------------------------

export type ThreadProfile =
  /** The runtime needs no profile. */
  | { kind: "none" }
  /** A valid profile for the header's runtime and epoch. */
  | { kind: "valid"; profile: ProfileId }
  /** A profile runtime without a valid profile: none was ever recorded (`recorded: false`), or the recorded one no longer
   * applies (a malformed value, another runtime's, or an earlier runtime epoch's). */
  | { kind: "missing"; runtime: string; recorded: boolean };

/** What a verified thread header says about its execution profile (§3.3). */
export function threadProfileOf(header: { runtime?: unknown; runtimeEpoch?: unknown; profile?: unknown }): ThreadProfile {
  const runtime = header.runtime;
  if (typeof runtime !== "string" || runtimeProfile(runtime) === undefined) return { kind: "none" };
  const state = headerProfileState(header);
  if (state.state === "valid") return { kind: "valid", profile: state.profile.id };
  return { kind: "missing", runtime, recorded: state.state === "invalid" };
}

/** The chip on a thread with a valid profile, and the marker on a profile-runtime thread without one. */
export function threadProfileChip(profile: ThreadProfile): { text: string; tone: "neutral" | "warning" } | undefined {
  if (profile.kind === "valid") return { text: profileName(profile.profile) ?? "执行配置", tone: "neutral" };
  if (profile.kind === "missing") return { text: `${PROFILE_RUNTIME_LABEL[profile.runtime] ?? profile.runtime} · 未记录执行配置`, tone: "warning" };
  return undefined;
}

export type ThreadProfileExplainer = {
  title: string;
  lines: string[];
  /** Present when adoption can be offered now: the button's words. */
  adopt?: string;
  /** Present when it cannot: one line saying why. */
  unavailable?: string;
};

/** The explainer under the chip or marker: what the state means, and whether adoption is offered and why not. */
export function threadProfileExplainer(profile: ThreadProfile,
  input: { machine: string; offer: ProfileOffer | undefined; writable: boolean; relaysQuestions?: boolean }): ThreadProfileExplainer | undefined {
  if (profile.kind === "valid") {
    const runtime = profileRuntimeLabel(profile.profile);
    return { title: profileName(profile.profile) ?? "执行配置", lines: [
      `这个线程在 ${profileName(profile.profile) ?? "执行配置"}下运行，是你在新建或换成 ${runtime} 时签名同意的。`,
      ...profileStatement(profile.profile, input.machine, input.relaysQuestions),
    ] };
  }
  if (profile.kind !== "missing") return undefined;
  const label = PROFILE_RUNTIME_LABEL[profile.runtime] ?? profile.runtime;
  const named = profileName(runtimeProfile(profile.runtime)) ?? "执行配置";
  // Antigravity has no pre-upgrade exception: a thread without its profile never runs it.
  const agy = profile.runtime === AGY_RUNTIME;
  const lines = [
    profile.recorded
      ? `这个线程记录的执行配置已不适用于它现在的 ${label} 运行（运行时换过，或记录无效）。在重新记录执行配置或换成其他运行时之前，它不会再运行，发出的消息会留在队列里。`
      : agy
        ? `这个线程没有记录 ${named}。在记录执行配置或换成其他运行时之前，它不会运行 ${label}，发出的消息会留在队列里。`
        : "这个线程是在 Bosun 记录执行配置之前开始的。机器把它登记为升级前已有的 DSH 线程时，它可以照旧运行；没有登记时，在记录执行配置或换成其他运行时之前，它不会再运行，发出的消息会留在队列里。",
    `记录执行配置后，这个线程按 ${named}运行。`,
  ];
  if (!input.writable) return { title: "未记录执行配置", lines, unavailable: "这个线程现在不能在这台设备上修改。" };
  if (!input.offer) return { title: "未记录执行配置", lines };
  return input.offer.offered
    ? { title: "未记录执行配置", lines, adopt: "记录执行配置…" }
    : { title: "未记录执行配置", lines, unavailable: input.offer.reason };
}

// ---- Adoption -------------------------------------------------------------------------------------------------------

export type AdoptionInput = {
  /** The thread's title as the person sees it. */
  thread: string;
  /** The writer machine's name. */
  machine: string;
  /** The header's runtime label ("DSH"). */
  runtime: string;
  /** Whether a profile was recorded before and no longer applies, or none was ever recorded. */
  recorded: boolean;
  /** Messages waiting in the thread's queue. */
  queued: number;
  /** The writer machine says it relays the runtime's questions (see `agyStatement`). */
  relaysQuestions?: boolean;
};

export type AdoptionConfirmation = {
  title: string; lines: string[];
  /** The heading over `statement` ("DSH 执行配置意味着："). */
  meaning: string;
  statement: string[]; warnings: string[]; confirm: string; cancel: string;
};

/**
 * The full confirmation before an adoption is signed: which thread, on which machine and runtime, what its header says now,
 * what recording the profile means, and that work held by the missing profile may run once it is recorded. It is shown every
 * time; nothing else (a settings save, an earlier consent on another thread) records a profile.
 */
export function adoptionConfirmation(input: AdoptionInput): AdoptionConfirmation {
  const profile = runtimeProfile(runtimeWireId(input.runtime)) ?? DSH_PROFILE;
  const name = profileName(profile) ?? "执行配置";
  return {
    title: "为这个线程记录执行配置？",
    lines: [
      `线程：“${input.thread}”，在 ${input.machine} 上用 ${input.runtime} 运行。`,
      input.recorded
        ? "它记录过的执行配置已不适用于现在的运行（运行时换过，或记录无效），现在没有有效的执行配置。"
        : "这个线程是在 Bosun 记录执行配置之前开始的，至今没有记录过执行配置。",
      `确认后，这台设备签名同意它以后在 ${name}下运行。签名只对这个线程现在的 ${input.runtime} 运行有效；换过运行时再换回来，需要重新同意。`,
      "记录不会改变正在运行的这一轮，也不改变模型、思考强度或权限模式。",
    ],
    meaning: `${name}意味着：`,
    statement: profileStatement(profile, input.machine, input.relaysQuestions),
    warnings: [
      input.queued > 0
        ? `这个线程有 ${input.queued} 条排队的消息。记录之后，它们和其他被暂停的工作可能会接着运行。`
        : "如果这个线程有被暂停的工作（排队的消息、等待交付的结果），记录之后它们可能会接着运行。",
    ],
    confirm: "记录执行配置",
    cancel: "取消",
  };
}

// ---- Refusals of create, switch, settings and adoption ----------------------------------------------------------------

export type ProfileCommandKind = "create" | "switch" | "settings" | "adopt";

const PROFILE_REFUSALS: Readonly<Record<string, string>> = {
  stale_runtime: "线程的运行时已经变化，这次什么都没有改动。看过线程现在的状态再决定。",
  unsupported_setting: "机器不接受这个执行配置，这次什么都没有改动。",
  unsupported_target: "机器现在不能在这个线程上使用 RUNTIME 执行配置（模式是只读，或执行配置不匹配），这次什么都没有改动。",
  runtime_unavailable: "这台机器现在不能运行 RUNTIME 执行配置（已关闭、未登录或不可用），这次什么都没有改动。",
  denied: "机器拒绝了这次操作：这台设备没有被允许这样做。",
  invalid: "机器认为这次请求无效（它可能还不支持执行配置），这次什么都没有改动。",
  missing_checkpoint: "设备列表需要先同步，这次没有发出。稍后再试。",
  list_behind: "设备列表需要先同步，这次没有发出。稍后再试。",
  fork: "账号的设备列表出现分叉，这次没有发出。",
  busy: "线程正忙，这次什么都没有改动。这一轮结束后再试。",
};

/** The words for a refused profile command, or undefined for a code this module has no words for (the caller's generic line).
 * `runtime` is the label the sentence names ("DSH", "Antigravity"). */
export function profileRefusalText(code: unknown, runtime = "DSH"): string | undefined {
  return typeof code === "string" && Object.hasOwn(PROFILE_REFUSALS, code) ? PROFILE_REFUSALS[code]!.replace("RUNTIME", runtime) : undefined;
}

/** The answer an adoption got, as the explainer shows it. `runtime` is the thread's runtime label. */
export function adoptionOutcomeText(code: string | undefined, runtime = "DSH"): string {
  if (code === undefined) return "已发出，等待机器确认。线程的标记会在机器的记录更新后变化。";
  if (code === "stale_runtime") return "线程的运行时已经变化，这次没有记录。看过线程现在的状态再决定。";
  if (code === "unsupported_setting") return "机器不接受这个执行配置，这次没有记录。";
  if (code === "runtime_unavailable") return `这台机器现在不能运行 ${runtime} 执行配置（已关闭或不可用），这次没有记录。`;
  if (code === "denied") return "机器拒绝了这次记录：这台设备没有被允许这样做。";
  if (code === "changed") return "线程已经变化（运行时、记录或写入机器不同了），这次什么都没有发出。看过线程现在的状态再决定。";
  if (code === "not_sent" || code === "offline") return "没有送达，这次没有记录。连接恢复后可以再试。";
  return profileRefusalText(code, runtime) ?? "不确定记录有没有送达，机器可能仍在处理。等线程的标记更新；一直没有变化再试一次。";
}

// ---- The source approval card (spawn_task, spawn_tasks, retry_task) ---------------------------------------------------

export type ApprovalProfileEntry = {
  /** The target machine id (named by the card, never printed). */
  target: string;
  runtime: string;
  project: string;
  /** The task text's first line, for a batch entry. */
  title: string;
  /** The task is a root this signature covers; a dependent gets its own approval when it is dispatched. */
  covered: boolean;
};

export type ApprovalProfile =
  | { state: "bound"; profile: ProfileId; batch: boolean; entries: ApprovalProfileEntry[] }
  /** The card names a profile this client version does not know or cannot run: no approve control. */
  | { state: "unknown" }
  /** The card's profile fields are malformed or disagree: no approve control, the card stays. */
  | { state: "malformed" };

const firstLine = (value: unknown) => text(value).trim().split("\n")[0]?.slice(0, 120) ?? "";

/**
 * The profile a bosun spawn approval binds (§8.4): `data.profile` beside the action, and `action.input.profile` inside it
 * (a batch: the top-level `input.profile`, and each profile entry's own). Undefined for a card that names no profile anywhere.
 * Every place must agree, the id must be a subtask profile this client knows and runs, and each named entry must be for that
 * profile's runtime; otherwise the card cannot be approved here.
 */
export function approvalProfileOf(data: Record<string, unknown>): ApprovalProfile | undefined {
  const action = object(data.action);
  if (action.server !== "bosun") {
    return Object.hasOwn(data, "profile") ? { state: "malformed" } : undefined;
  }
  const input = object(action.input);
  const tasks = Array.isArray(input.tasks) ? input.tasks.map(object) : [];
  const named = Object.hasOwn(data, "profile") || Object.hasOwn(input, "profile") || tasks.some(entry => Object.hasOwn(entry, "profile"));
  if (!named) return undefined;
  const profile = data.profile;
  if (typeof profile !== "string" || input.profile !== profile) return { state: "malformed" };
  if (!isChildProfile(profile) || !isImplementedProfile(profile)) return { state: "unknown" };
  const runtime = PROFILE_RUNTIMES[profile];
  const entry = (value: Record<string, unknown>, covered: boolean): ApprovalProfileEntry | undefined =>
    typeof value.target === "string" && value.target && typeof value.project === "string" && value.project && value.runtime === runtime
      ? { target: value.target, runtime, project: value.project, title: firstLine(value.text), covered } : undefined;
  if (action.name === "spawn_tasks") {
    const entries: ApprovalProfileEntry[] = [];
    for (const task of tasks) {
      if (!Object.hasOwn(task, "profile")) {
        // An entry without a profile must not be for the profile's runtime: that would run it without one.
        if (task.runtime === runtime) return { state: "malformed" };
        continue;
      }
      if (task.profile !== profile) return { state: "malformed" };
      const dependencies = Array.isArray(task.dependencies) ? task.dependencies : [];
      const read = entry(task, dependencies.length === 0);
      if (!read) return { state: "malformed" };
      entries.push(read);
    }
    return entries.length ? { state: "bound", profile, batch: true, entries } : { state: "malformed" };
  }
  if (action.name !== "spawn_task" && action.name !== "retry_task") return { state: "malformed" };
  const read = entry(input, true);
  return read ? { state: "bound", profile, batch: false, entries: [read] } : { state: "malformed" };
}

/** What the target's published policy says it will do with a profile request from `source` (§§8.6, 11.5). */
export type TargetProfileExpectation = "accept" | "ask" | "reject" | "not_allowed" | "unknown";

/**
 * From the target's verified `machineSettings.taskPolicy` and `taskProfilePolicy`: a rule that rejects the source rejects; a
 * default rule whose runtime list leaves the profile's runtime out refuses it; a rule that lists the profile follows its own
 * decision; any other rule asks the target's user for this attempt. Without both published values nothing is known.
 */
export function targetProfileExpectation(target: Pick<Machine, "machineSettings" | "taskProfilePolicy"> | undefined,
  source: string, profile: ProfileId): TargetProfileExpectation {
  const policy = target?.machineSettings?.taskPolicy;
  const profiles = target?.taskProfilePolicy;
  if (!policy || !profiles || policy.revision !== profiles.revision) return "unknown";
  const peer = policy.peers.some(entry => entry.source === source);
  // Discovery omits the machine's own rule from the settings projection, so its decision is unknown.
  if (!peer && profiles.peers.some(entry => entry.source === source)) return "unknown";
  const decision = peerDecision(policy, source);
  if (decision === "reject") return "reject";
  const runtimes = peer ? undefined : policy.default.runtimes;
  if (runtimes !== undefined && runtimes !== "all" && !runtimes.includes(PROFILE_RUNTIMES[profile])) return "not_allowed";
  return ruleProfiles(profiles, policy.peers, source).includes(profile) ? decision : "ask";
}

/** The profiles the rule that applies to `source` lists: its peer entry when the source has a peer rule, else the default. */
export function ruleProfiles(profiles: TaskProfilePolicy, peers: readonly { source: string }[], source: string): readonly ProfileId[] {
  if (peers.some(entry => entry.source === source)) return profiles.peers.find(entry => entry.source === source)?.profiles ?? [];
  return profiles.default;
}

export type SourceApprovalView = {
  title: string;
  /** Where the task runs, one line per target (a batch: one per profile entry). */
  targets: string[];
  statement: string[];
  /** The rule of this consent: once, for this dispatch only. */
  once: string;
  /** What each target machine is expected to do in addition. */
  expectations: string[];
  approve: string;
  decline: string;
};

export type SourceApprovalNames = {
  machine: (id: string) => string;
  project: (machine: string, project: string) => string;
  /** The parent writer, which the target's policy names as the source. */
  source: string;
  target: (id: string) => Pick<Machine, "machineSettings" | "taskProfilePolicy"> | undefined;
};

const EXPECTATION_TEXT: Readonly<Record<TargetProfileExpectation, (machine: string) => string>> = {
  accept: machine => `${machine} 的接单策略已允许 DSH 执行配置，任务符合其他接单条件时会直接接单。`,
  ask: machine => `如果任务符合 ${machine} 的接单条件，它还会请那边的用户单独批准这一次。`,
  reject: machine => `${machine} 的接单策略会拒绝来自当前机器的任务，这个任务不会运行。`,
  not_allowed: machine => `${machine} 的接单策略不接受 DSH 的任务，这个任务不会运行。`,
  unknown: machine => `无法根据已公布的接单策略判断 ${machine} 是否还会单独请求批准。`,
};

/** Everything the source approval card says about the profile it binds. */
export function sourceApprovalView(profile: Extract<ApprovalProfile, { state: "bound" }>, names: SourceApprovalNames): SourceApprovalView {
  const targets = profile.entries.map(entry => {
    const where = `${names.machine(entry.target)} · DSH · ${names.project(entry.target, entry.project)}`;
    if (!profile.batch) return `子任务将在 ${where} 上运行，使用 DSH 执行配置。`;
    return `“${entry.title || "未命名任务"}” · ${where}${entry.covered ? "" : "（要等前置任务完成，派发时会另外请你批准）"}`;
  });
  const machines = [...new Set(profile.entries.map(entry => entry.target))];
  const first = machines[0];
  return {
    title: profile.batch ? "派发 DSH 子任务 · 执行配置需你批准" : "派发 DSH 子任务 · 执行配置需你批准",
    targets: profile.batch ? [`这批任务中有 ${profile.entries.length} 个使用 DSH 执行配置：`, ...targets] : targets,
    statement: dshStatement(first === undefined ? "目标机器" : names.machine(first)),
    once: profile.batch
      ? "这次批准只对上面这些现在就派发的任务有效。每次派发、每次重试都需要重新批准，不能记住。"
      : "这次批准只对这一次派发有效。每次派发、每次重试都需要重新批准，不能记住。",
    expectations: machines.map(machine => EXPECTATION_TEXT[targetProfileExpectation(names.target(machine), names.source, profile.profile)](names.machine(machine))),
    approve: "批准这一次",
    decline: "拒绝",
  };
}

/** Why an unknown or malformed profile card has no approve control. */
export const approvalProfileBlocked: Readonly<Record<"unknown" | "malformed", string>> = {
  unknown: "这个请求要求一个执行配置，但这个客户端版本不认识它，不能在这里批准。更新客户端后再处理，或者拒绝。",
  malformed: "这个请求的执行配置信息不完整或互相矛盾，不能在这里批准。可以拒绝。",
};

// ---- Incoming task requests (target side) -----------------------------------------------------------------------------

export type IncomingProfileView = { title: string; statement: string[]; footer: string; accept: string; decline: string };

/** The incoming card of a request that names a profile: who asks, the statement for this machine, and that it is once only. */
export function incomingProfileView(input: { source: string; target: string; profile: ProfileId }): IncomingProfileView {
  return {
    title: `${input.source} 请求在 ${input.target} 上用 ${profileName(input.profile) ?? "执行配置"}运行任务`,
    statement: dshStatement(input.target),
    footer: "这次决定只对这一次尝试有效，不能记住。如需以后自动接受，请在 设置 → 机器 → 接单权限 中允许 DSH 执行配置。",
    accept: "仅允许这一次",
    decline: "拒绝",
  };
}

/** The line that replaces 记住此来源的决定 on a profile request. */
export const INCOMING_NO_REMEMBER = "DSH 执行配置的决定不能记住，每次都要单独决定。";
/** A request the target withdrew before anyone decided. */
export const INCOMING_WITHDRAWN = "这个请求已被撤回，不再等待决定。";

// ---- Policy editor -----------------------------------------------------------------------------------------------------

export type PolicyProfileControl = {
  /** The switch's state: whether the rule lists the profile now. */
  on: boolean;
  enabled: boolean;
  /** Why the switch cannot be changed, when it cannot. */
  reason?: string;
};

export const POLICY_PROFILE_LABEL = "接受 DSH 子任务（DSH 执行配置）";
export const POLICY_PROFILE_NOTE = "“所有运行器”不包含 DSH 执行配置。不打开这一项时，派到这台机器的 DSH 子任务每次都要在这里单独批准。";
export const POLICY_PROFILE_OUTDATED = "这台机器上的 Bosun 需要更新后才能设置 DSH 执行配置。";

/** The DSH switch of one rule (the default rule, or one source's), from the machine's verified inventory only. */
export function policyProfileControl(machine: Pick<Machine, "taskProfileChildren" | "taskProfilePolicy" | "machineSettings">,
  source: "default" | string, writable: boolean): PolicyProfileControl | undefined {
  const policy = machine.machineSettings?.taskPolicy;
  if (!policy) return undefined;
  const profiles = machine.taskProfilePolicy;
  if (machine.taskProfileChildren !== true || !profiles) return { on: false, enabled: false, reason: POLICY_PROFILE_OUTDATED };
  const listed = source === "default" ? profiles.default : ruleProfiles(profiles, policy.peers, source);
  // The published profile list and the settings snapshot must be the same revision, or the switch would sign against a stale list.
  const current = profiles.revision === policy.revision;
  return { on: listed.includes(DSH_PROFILE), enabled: writable && current,
    ...(!current && { reason: "正在读取这台机器最新的接单设置。" }) };
}

/** The `profiles` patch for one rule: its current list with the DSH profile added or removed, other ids kept as they are. */
export function profilesPatch(machine: Pick<Machine, "taskProfilePolicy" | "machineSettings">, source: "default" | string, on: boolean):
  { profiles: { source: string; profiles: ProfileId[] } } | undefined {
  const profiles = machine.taskProfilePolicy;
  const policy = machine.machineSettings?.taskPolicy;
  if (!profiles || !policy) return undefined;
  const listed = source === "default" ? profiles.default : ruleProfiles(profiles, policy.peers, source);
  const next = on ? [...new Set([...listed, DSH_PROFILE])] : listed.filter(id => id !== DSH_PROFILE);
  return { profiles: { source, profiles: next } };
}

/** The confirmation before the switch is turned on: what accepting DSH subtasks under this rule means on this machine. `from` names
 * who sends them ("其他机器", or one machine's name). */
export function policyProfileConfirmation(machine: string, from: string): { title: string; lines: string[]; statement: string[]; confirm: string; cancel: string } {
  return {
    title: "允许 DSH 子任务？",
    lines: [
      `${from}派到 ${machine} 的 DSH 子任务，会按这条规则的决定处理（自动接受或需要你批准），不再因为执行配置而每次单独询问。`,
      "来源那边每次派发仍需要它的用户批准执行配置。",
    ],
    statement: dshStatement(machine),
    confirm: "允许",
    cancel: "取消",
  };
}

// ---- Task cards (parent side) -------------------------------------------------------------------------------------------

/** The task card's `profile`, when it names one this client knows; anything else is ignored (it never adds a control). */
export function taskProfileOf(data: Record<string, unknown>): ProfileId | undefined {
  return isChildProfile(data.profile) ? data.profile : undefined;
}

/** A profile attempt waiting for its source approval: `blocked`, with a profile, no prerequisite and no reason. */
export function awaitingSourceApproval(data: Record<string, unknown>): boolean {
  const blockedBy = Array.isArray(data.blockedBy) ? data.blockedBy : [];
  return data.state === "blocked" && taskProfileOf(data) !== undefined && blockedBy.length === 0 &&
    (data.reason === undefined || data.reason === null || data.reason === "");
}

export const AWAITING_APPROVAL_LABEL = "等你批准执行配置";
export const AWAITING_APPROVAL_TEXT = "这个 DSH 子任务要等你在本线程批准执行配置后才会发出。";
export const AWAITING_APPROVAL_OPEN = "查看审批";
export const AWAITING_APPROVAL_NO_CARD = "本线程现在没有等你处理的审批：父线程的下一轮会重新请你批准。";

const PROFILE_TASK_REASONS: Readonly<Record<string, string>> = {
  bind_mismatch: "批准的内容与要派发的任务不一致，任务没有发出",
  invalid: "目标机器认为这个任务请求无效，任务没有启动",
  unsupported_target: "目标机器不支持 DSH 子任务，或已关闭 DSH 执行配置",
  runtime_not_allowed: "目标机器不允许以 DSH 执行配置运行",
  policy_changed: "目标机器的接单策略在启动前变了，任务没有启动",
  policy_rejected: "目标机器的接单策略拒绝了这个任务",
  expired: "没有在期限内得到批准，任务没有启动",
  invalid_schema: "目标机器的 Bosun 版本不支持 DSH 子任务",
};

/** The words for a profile attempt's reason code; undefined for a code with no profile-specific words (the card's own words apply). */
export function profileTaskReasonText(reason: unknown): string | undefined {
  return typeof reason === "string" && Object.hasOwn(PROFILE_TASK_REASONS, reason) ? PROFILE_TASK_REASONS[reason] : undefined;
}

/**
 * The waiting spawn approval of a thread that would dispatch `task`'s `attempt`, by the action it is bound to: a single spawn or
 * retry names the task and attempt in its input, a batch lists them. Undefined when none waits now.
 */
export function approvalForTask(items: Iterable<{ kind: string; id: string; state?: string; toolInput?: unknown; tool?: { server: string } }>,
  task: string, attempt: string): string | undefined {
  let found: string | undefined;
  for (const item of items) {
    if (item.kind !== "approval" || item.state !== "pending" || item.tool?.server !== "bosun") continue;
    const input = object(item.toolInput);
    const entries = Array.isArray(input.tasks) ? input.tasks.map(object) : [input];
    if (entries.some(entry => entry.task === task && entry.attempt === attempt)) found = item.id;
  }
  return found;
}

// ---- Delegation picker ----------------------------------------------------------------------------------------------------

export const dispatchProfileReasons = {
  sourceNoProfileChildren: "当前机器的 Bosun 版本不支持派发 DSH 子任务",
  targetNoProfileChildren: "目标机器的 Bosun 版本不支持 DSH 子任务",
  profileDisabled: "目标机器已关闭 DSH 执行配置",
} as const;

export const dispatchProfileNotes = {
  eachTime: "派给 DSH 的任务每次都需要你在本线程批准执行配置",
  targetAsks: "接单前还需要在这台机器上批准",
} as const;

/** Why DSH cannot be picked on a target, or undefined when it can (§8.4 target capability, read from verified inventory). */
export function dispatchProfileBlock(source: Pick<Machine, "taskProfileChildren"> | null | undefined,
  target: Pick<Machine, "taskProfileChildren" | "runtimes">): string | undefined {
  if (source?.taskProfileChildren !== true) return dispatchProfileReasons.sourceNoProfileChildren;
  if (target.taskProfileChildren !== true) return dispatchProfileReasons.targetNoProfileChildren;
  const row = target.runtimes?.find(entry => entry.id === DSH_RUNTIME);
  if (!row?.profiles?.includes(DSH_PROFILE)) return dispatchProfileReasons.profileDisabled;
  return undefined;
}

// ---- User retry (version 2) ---------------------------------------------------------------------------------------------

/** The lines a retry confirmation adds for a version-2 action: which profile, what it means, and that this signature is the consent. */
export function retryProfileLines(profile: ProfileId, machine: string): { lines: string[]; statement: string[] } {
  return {
    lines: [
      `这次重试使用 ${profileName(profile) ?? "执行配置"}，权限固定为「需审批」。确认就是你对这一次新尝试使用 DSH 执行配置的同意，父线程里不会再出现审批卡片。`,
    ],
    statement: dshStatement(machine),
  };
}

// ---- The switch confirmation ----------------------------------------------------------------------------------------------

export type SwitchProfile =
  | { profile: ProfileId; sheet: ProfileConsentSheet }
  | { blocked: string };

/**
 * What a switch to `runtime` (a label, "DSH") adds to the switch confirmation: the consent sheet and the profile its confirm signs,
 * or why it cannot be confirmed now. Undefined for a runtime that runs without a profile.
 */
export function switchProfile(machine: Pick<Machine, "name" | "runtimes" | "taskProfileChildren"> | null | undefined,
  runtime: string, thread: string, from: string): SwitchProfile | undefined {
  const wire = runtimeWireId(runtime);
  if (runtimeProfile(wire) === undefined) return undefined;
  if (!machine) return { blocked: `还不知道这台机器是否支持 ${runtime} 执行配置。` };
  const offer = profileOffer(machine, wire)!;
  if (!offer.offered) return { blocked: offer.reason };
  return { profile: offer.profile, sheet: consentSheet(offer.profile, machine.name, { kind: "switch", thread, from },
    machineRelaysQuestions(machine, offer.profile)) };
}
