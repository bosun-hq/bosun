// Settings → 机器 (#554, protocol §5.13): which controls are offered for a machine, the values and patches they produce, the
// revision handling, and what every refusal says. The module has no UI imports and apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here, where CI collects it. The page tests are in apps/client/MachineSettings.test.tsx.
import { describe, expect, test } from "bun:test";
import type { MachineTaskPolicy } from "@bosun/protocol";
import {
  ALL_PROJECTS, canRetryRemoval, canSaveName, capPatch, confirmed, CURRENT_LIST, decisionPatch, editFailure, editFailureMessages,
  machineControls, modeOptions, normalizeMachineName, peerDecision, peerDetail, peerPatch, policyChanges, projectChoices, projectsPatch,
  removeFailure, removeFailureMessages, removeLines, removedText, revisionOf, shownMode, staleMessage, stricterLocalCap, terminalMode,
  type EditFailureKind, type MachineAbilities, type RemoveFailureKind,
} from "../../apps/client/src/data/machine-settings";
import type { Machine } from "../../apps/client/src/data/types";

const MINI = "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOOK = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const VM = "dev_cccccccccccccccccccccccccc";

const policy = (over: Partial<MachineTaskPolicy> = {}): MachineTaskPolicy => ({
  revision: 4, cap: "approval_required", localCap: null,
  default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
  peers: [{ source: BOOK, decision: "accept" }], ...over,
});
const machine = (over: Partial<Machine> = {}): Machine => ({
  id: MINI, name: "Mac mini", online: true, lastSeen: "刚刚", presenceUnknown: false,
  machineSettings: { daemonVersion: "0.1.0", registeredProjects: 3, labelRevision: 2, taskPolicy: policy() },
  terminalPolicy: { mode: "account", revision: 7, localOverride: null }, ...over,
});
const abilities = (over: Partial<MachineAbilities> = {}): MachineAbilities => ({
  connected: true, signs: { rename: true, taskPolicy: true, terminal: true, remove: true }, ...over,
});
const names: Record<string, string> = { [BOOK]: "MacBook Pro", [VM]: "dev-vm" };
const name = (id: string) => names[id] ?? "其他机器";

describe("which controls are offered", () => {
  test("a machine that advertised everything, on a live connection, has every control enabled", () => {
    expect(machineControls(machine(), abilities())).toMatchObject({
      rename: { enabled: true }, policyEnabled: true, terminalEnabled: true, removeEnabled: true,
      policy: { revision: 4 }, terminal: { mode: "account", revision: 7 },
    });
  });

  test("a legacy machine without machineSettings keeps rename and the policy controls disabled with no values", () => {
    const controls = machineControls(machine({ machineSettings: undefined, terminalPolicy: undefined }), abilities());
    expect(controls.rename.enabled).toBe(false);
    expect(controls.policyEnabled).toBe(false);
    expect(controls.policy).toBeUndefined();
    expect(controls.terminal).toBeUndefined();
    expect(controls.terminalEnabled).toBe(false);
  });

  test("machineSettings without a task policy: rename is on, the policy values are a dash (no default is invented)", () => {
    const controls = machineControls(machine({ machineSettings: { daemonVersion: "0.1.0", registeredProjects: 0, labelRevision: 0 } }), abilities());
    expect(controls.rename.enabled).toBe(true);
    expect(controls.policy).toBeUndefined();
    expect(controls.policyEnabled).toBe(false);
  });

  test("a malformed terminal policy is not a policy", () => {
    expect(machineControls(machine({ terminalPolicy: { mode: "account", revision: 1 } as never }), abilities()).terminal).toBeUndefined();
    expect(machineControls(machine({ terminalPolicy: { mode: "maybe", revision: 1, localOverride: null } as never }), abilities()).terminal).toBeUndefined();
  });

  test("without a live account connection (behind, frozen, reconnecting) nothing that signs is enabled", () => {
    const controls = machineControls(machine(), abilities({ connected: false }));
    expect(controls).toMatchObject({ rename: { enabled: false }, policyEnabled: false, terminalEnabled: false, removeEnabled: false });
    // The last verified values are still known, so the page can draw them disabled.
    expect(controls.policy?.revision).toBe(4);
  });

  test("an offline or presence-unknown machine takes no edit; removal does not need the machine", () => {
    for (const over of [{ online: false }, { presenceUnknown: true }]) {
      const controls = machineControls(machine(over), abilities());
      expect(controls).toMatchObject({ rename: { enabled: false }, policyEnabled: false, terminalEnabled: false, removeEnabled: true });
    }
  });

  test("each signed command is enabled only when this window can sign it", () => {
    expect(machineControls(machine(), abilities({ signs: { rename: false, taskPolicy: true, terminal: true, remove: true } })).rename.enabled).toBe(false);
    expect(machineControls(machine(), abilities({ signs: { rename: true, taskPolicy: false, terminal: true, remove: true } })).policyEnabled).toBe(false);
    expect(machineControls(machine(), abilities({ signs: { rename: true, taskPolicy: true, terminal: false, remove: true } })).terminalEnabled).toBe(false);
    expect(machineControls(machine(), abilities({ signs: { rename: true, taskPolicy: true, terminal: true, remove: false } })).removeEnabled).toBe(false);
  });
});

describe("values shown", () => {
  test("the mode is the saved cap, else the default rule's own mode; a stricter local cap is reported", () => {
    expect(shownMode(policy({ cap: "auto_edit" }))).toBe("auto_edit");
    expect(shownMode(policy({ cap: null, default: { decision: "ask", maxMode: "read_only", projects: "all", runtimes: "all" } }))).toBe("read_only");
    expect(stricterLocalCap(policy({ cap: "full_access", localCap: "read_only" }))).toBe("read_only");
    expect(stricterLocalCap(policy({ cap: "approval_required", localCap: "full_access" }))).toBeUndefined();
    expect(stricterLocalCap(policy({ cap: "approval_required", localCap: "approval_required" }))).toBeUndefined();
    expect(stricterLocalCap(policy({ localCap: null }))).toBeUndefined();
    expect(modeOptions.map(option => option.value)).toEqual(["read_only", "approval_required", "auto_edit", "full_access"]);
    expect(modeOptions.map(option => option.label)).toEqual(["只读", "需审批", "自动编辑", "完全放行"]);
  });

  test("a peer without a rule follows the default, and only a state that needs saying has a detail line", () => {
    const rule = policy({ default: { decision: "reject", maxMode: "read_only", projects: "all", runtimes: "all" } });
    expect(peerDecision(rule, BOOK)).toBe("accept");
    expect(peerDecision(rule, VM)).toBe("reject");
    expect(peerDetail("accept")).toBeUndefined();
    expect(peerDetail("ask")).toBe("每次都需要你批准");
    expect(peerDetail("reject")).toBe("已拒绝它派来的任务");
  });

  test("the project menu offers all registered projects, one project by name, and shows a list the machine already holds", () => {
    const registered = [{ id: "prj_a", name: "pay-gateway" }, { id: "prj_b", name: "docs" }];
    expect(projectChoices("all", registered)).toEqual({ value: ALL_PROJECTS, options: [
      { value: "all", label: "只限已登记项目" }, { value: "project:prj_a", label: "只用“pay-gateway”" }, { value: "project:prj_b", label: "只用“docs”" },
    ] });
    expect(projectChoices(["prj_b"], registered).value).toBe("project:prj_b");
    const list = projectChoices(["prj_a", "prj_b"], registered);
    expect(list.value).toBe(CURRENT_LIST);
    expect(list.options.at(-1)).toEqual({ value: "list", label: "指定 2 个项目", disabled: true });
    // A single project that is not registered here (or no project list read yet) is a list, never a made-up name.
    expect(projectChoices(["prj_gone"], registered).value).toBe(CURRENT_LIST);
    expect(projectChoices("all", null).options).toHaveLength(1);
    expect(projectChoices([], registered).options.at(-1)?.label).toBe("指定 0 个项目");
  });

  test("the terminal switch writes account or disabled", () => {
    expect(terminalMode(true)).toBe("account");
    expect(terminalMode(false)).toBe("disabled");
  });
});

describe("patches are the contract's closed variants", () => {
  test("cap, default decision, peer and projects each carry exactly one field", () => {
    expect(capPatch("read_only")).toEqual({ cap: "read_only" });
    expect(decisionPatch("accept")).toEqual({ default: { decision: "accept" } });
    expect(peerPatch(VM, true)).toEqual({ peer: { source: VM, decision: "accept" } });
    // Off is 每次都需要你批准, which is `ask`; the page never signs `reject` from a switch.
    expect(peerPatch(VM, false)).toEqual({ peer: { source: VM, decision: "ask" } });
    const registered = [{ id: "prj_a", name: "pay-gateway" }];
    expect(projectsPatch("all", registered)).toEqual({ default: { projects: "all" } });
    expect(projectsPatch("project:prj_a", registered)).toEqual({ default: { projects: ["prj_a"] } });
  });

  test("a project that is not a registration on this machine, and the read-only list entry, produce no patch", () => {
    const registered = [{ id: "prj_a", name: "pay-gateway" }];
    expect(projectsPatch("project:prj_other", registered)).toBeUndefined();
    expect(projectsPatch("project:prj_a", null)).toBeUndefined();
    expect(projectsPatch(CURRENT_LIST, registered)).toBeUndefined();
    expect(projectsPatch("", registered)).toBeUndefined();
  });
});

describe("rename", () => {
  test("a name is trimmed, 1-128 bytes, without controls or separators", () => {
    expect(normalizeMachineName("  小机器  ")).toBe("小机器");
    expect(normalizeMachineName("   ")).toBeUndefined();
    expect(normalizeMachineName("")).toBeUndefined();
    expect(normalizeMachineName("a\nb")).toBeUndefined();
    expect(normalizeMachineName("a\u0085b")).toBeUndefined();
    expect(normalizeMachineName("a\u2028b")).toBeUndefined();
    expect(normalizeMachineName("a\u2029b")).toBeUndefined();
    expect(normalizeMachineName("x".repeat(128))).toBe("x".repeat(128));
    expect(normalizeMachineName("x".repeat(129))).toBeUndefined();
    // 42 three-byte characters are 126 bytes; 43 are 129.
    expect(normalizeMachineName("机".repeat(42))).toBe("机".repeat(42));
    expect(normalizeMachineName("机".repeat(43))).toBeUndefined();
  });

  test("saving needs a valid name that differs from the one shown", () => {
    expect(canSaveName("Mac mini", "Mac mini")).toBe(false);
    expect(canSaveName("  Mac mini ", "Mac mini")).toBe(false);
    // The stand-in word for an unnamed machine is never signed as a name.
    expect(canSaveName("另一台机器", "")).toBe(false);
    expect(canSaveName(" 另一台机器 2 ", "Mac mini")).toBe(false);
    expect(canSaveName("另一台机器人", "Mac mini")).toBe(true);
    expect(canSaveName("Studio", "Mac mini")).toBe(true);
    expect(canSaveName("   ", "Mac mini")).toBe(false);
  });
});

describe("revisions and confirmation", () => {
  test("each edit is fenced by the revision of what it changes", () => {
    const m = machine();
    expect(revisionOf(m, "rename")).toBe(2);
    for (const key of ["decision", "mode", "projects", `peer:${BOOK}`] as const) expect(revisionOf(m, key)).toBe(4);
    expect(revisionOf(m, "terminal")).toBe(7);
    expect(revisionOf(machine({ machineSettings: undefined, terminalPolicy: undefined }), "rename")).toBeUndefined();
    expect(revisionOf(machine({ machineSettings: undefined, terminalPolicy: undefined }), "decision")).toBeUndefined();
    expect(revisionOf(machine({ terminalPolicy: undefined }), "terminal")).toBeUndefined();
  });

  test("only a higher revision in the inventory confirms an accepted edit", () => {
    expect(confirmed(4, 5)).toBe(true);
    expect(confirmed(4, 4)).toBe(false);
    expect(confirmed(4, 3)).toBe(false);
    expect(confirmed(4, undefined)).toBe(false);
  });
});

describe("what changed under a stale edit", () => {
  const before = policy();
  test("lists each visible difference with the machines' names", () => {
    const after = policy({ revision: 5, cap: "read_only", localCap: "read_only",
      default: { decision: "accept", maxMode: "read_only", projects: ["prj_a"], runtimes: "all" },
      peers: [{ source: BOOK, decision: "ask" }, { source: VM, decision: "reject" }] });
    expect(policyChanges(before, after, name)).toEqual([
      "接受其他机器派来的任务：需要你批准 → 自动接受",
      "子任务最高运行模式：需审批 → 只读",
      "允许的工作目录",
      "这台机器本机设置的上限",
      "自动接受来自 MacBook Pro：自动接受 → 需要你批准",
      "自动接受来自 dev-vm：需要你批准 → 拒绝",
    ]);
  });

  test("a revision bump with no visible difference lists nothing", () => {
    expect(policyChanges(before, policy({ revision: 5 }), name)).toEqual([]);
  });

  test("until the newer inventory arrives it says the settings are being read again, then what differs", () => {
    const edit = { key: "decision" as const, revision: 4, before };
    expect(staleMessage(edit, { revision: 4, policy: before }, name)).toBe("机器上的设置已经被改动，正在读取最新设置。这次修改没有保存。");
    expect(staleMessage(edit, { revision: 5, policy: policy({ revision: 5, default: { decision: "reject", maxMode: "approval_required", projects: "all", runtimes: "all" } }) }, name))
      .toBe("接单权限在你修改之前已被改动：接受其他机器派来的任务：需要你批准 → 拒绝。这次修改没有保存，显示的是最新设置，确认后再改。");
    expect(staleMessage(edit, { revision: 5, policy: policy({ revision: 5 }) }, name))
      .toBe("接单权限在你修改之前已被改动。这次修改没有保存，显示的是最新设置，确认后再改。");
    expect(staleMessage({ key: "rename", revision: 2 }, { revision: 3 }, name)).toBe("名称在你修改之前已被改动。这次修改没有保存，显示的是最新设置，确认后再改。");
    expect(staleMessage({ key: "terminal", revision: 7 }, { revision: 7 }, name)).toContain("正在读取最新设置");
    expect(staleMessage({ key: "terminal", revision: 7 }, { revision: 8 }, name)).toContain("终端设置");
    // A rename or terminal edit never lists policy differences, even when the policy changed too.
    const changed = policy({ revision: 5, default: { decision: "reject", maxMode: "read_only", projects: "all", runtimes: "all" } });
    for (const key of ["rename", "terminal"] as const) {
      const message = staleMessage({ key, revision: 2, before }, { revision: 3, policy: changed }, name);
      expect(message).not.toContain("接受其他机器派来的任务");
      expect(message).not.toContain("子任务最高运行模式");
    }
  });
});

describe("what a failed edit says", () => {
  const signed = (reason: string) => ({ code: reason, result: { outcome: "rejected", reason } });

  test("a signed refusal maps to its own state", () => {
    const cases: [string, EditFailureKind][] = [
      ["stale_revision", "stale"], ["not_client", "not_client"], ["fork", "fork"], ["missing_checkpoint", "missing_checkpoint"],
      ["list_behind", "list_behind"], ["wrong_account", "wrong_account"], ["expired", "expired"], ["invalid", "invalid"],
      ["unavailable", "unavailable"], ["busy", "busy"], ["unsupported_op", "unsupported"], ["internal_error", "internal"],
      ["delivery_unknown", "unknown"], ["something_new", "failed"],
    ];
    for (const [reason, kind] of cases) expect(editFailure(signed(reason)).kind).toBe(kind);
    expect(editFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } }).kind).toBe("unknown");
  });

  test("what the client raises before sending is not sent; no answer in time is unknown, never success or a plain failure", () => {
    for (const [code, kind] of [
      ["stale_revision", "stale"], ["not_target", "not_target"], ["unsupported_op", "unsupported"], ["unavailable", "disconnected"],
      ["fork", "fork"], ["list_behind", "list_behind"], ["not_sent", "not_sent"], ["mailbox_full", "not_sent"], ["closed", "not_sent"],
      ["too_large", "not_sent"],
    ] as const) expect(editFailure({ code }).kind).toBe(kind);
    // The wait running out is a ProtocolError("expired") with no signed result: the machine may have applied the edit.
    expect(editFailure({ code: "expired" }).kind).toBe("unknown");
    expect(editFailure(new Error("socket closed")).kind).toBe("unknown");
    expect(editFailure(undefined).kind).toBe("unknown");
    expect(editFailure("boom").kind).toBe("unknown");
  });

  test("a name the client refuses shows the name rule; for any other edit a local invalid is just not sent", () => {
    expect(editFailure({ code: "invalid" }, "rename").kind).toBe("bad_name");
    for (const key of ["decision", "mode", "projects", "terminal", `peer:${BOOK}`] as const) expect(editFailure({ code: "invalid" }, key).kind).toBe("not_sent");
    expect(editFailure({ code: "invalid" }).kind).toBe("not_sent");
    expect(editFailureMessages.bad_name).toContain("1 到 128 个字节");
    // The machine's own `invalid` is a signed answer and keeps its own state.
    expect(editFailure({ code: "invalid", result: { outcome: "rejected", reason: "invalid" } }, "rename").kind).toBe("invalid");
  });

  test("a machine's invalid does not blame the clock alone: it may be a project that no longer exists", () => {
    expect(editFailureMessages.invalid).toContain("项目已不存在");
    expect(editFailureMessages.invalid).toContain("时钟");
    expect(editFailureMessages.invalid).not.toContain("超过一分钟");
  });

  test("every state but stale has its own distinct Chinese message, and an uncertain one is not worded as saved or failed", () => {
    const messages = Object.values(editFailureMessages);
    expect(new Set(messages).size).toBe(messages.length);
    for (const message of messages) expect(message).toMatch(/[一-鿿]/);
    expect(editFailureMessages.unknown).toContain("不确定");
    expect(editFailureMessages.unknown).toContain("不要当作已保存");
    expect(editFailureMessages.unknown).not.toBe(editFailureMessages.failed);
    // The device-list problems are told apart.
    expect(new Set([editFailureMessages.fork, editFailureMessages.missing_checkpoint, editFailureMessages.list_behind]).size).toBe(3);
  });
});

describe("removal", () => {
  test("a thrown error maps to its own state; anything unrecognised is unknown, never a definite failure", () => {
    for (const code of ["not_target", "wrong_account", "not_client", "missing_checkpoint", "fork", "list_behind", "invalid", "expired",
      "cutoff_unrepresentable", "removal_pending", "unavailable"] as const) {
      expect(removeFailure({ code }).kind).toBe(code);
    }
    expect(removeFailure({ code: "internal_error" }).kind).toBe("internal");
    expect(removeFailure({ code: "seq_conflict" }).kind).toBe("unknown");
    expect(removeFailure(new Error("socket reset")).kind).toBe("unknown");
    expect(removeFailure(undefined).kind).toBe("unknown");
  });

  test("every state has its own message; pending and unknown say the machine may still be in the list", () => {
    const kinds = Object.keys(removeFailureMessages) as RemoveFailureKind[];
    expect(new Set(Object.values(removeFailureMessages)).size).toBe(kinds.length);
    expect(removeFailureMessages.pending).toContain("还没有");
    expect(removeFailureMessages.unknown).toContain("不确定");
  });

  test("a repeat helps only where it can", () => {
    for (const kind of ["list_behind", "missing_checkpoint", "expired", "unavailable", "internal", "unknown"] as const) expect(canRetryRemoval(kind)).toBe(true);
    for (const kind of ["fork", "wrong_account", "not_client", "not_target", "removal_pending", "cutoff_unrepresentable", "pending", "invalid"] as const) {
      expect(canRetryRemoval(kind)).toBe(false);
    }
  });

  test("the confirmation names the machine and says what the contract says removal does", () => {
    const lines = removeLines("Mac mini");
    expect(lines.length).toBe(4);
    expect(removeLines("Mac mini", true).length).toBe(5);
    expect(removeLines("Mac mini", true)[0]).toContain("Mac mini 是账号里的最后一台机器");
    expect(removeLines("Mac mini", false)).toEqual(lines);
    expect(lines[0]).toContain("从你的账号里撤销 Mac mini");
    expect(lines[0]).toContain("终端、预览和任务会停止");
    expect(lines[1]).toContain("线程密钥会轮换");
    expect(lines[1]).toContain("不会重新加密");
    expect(lines[2]).toContain("Mac mini 写入的线程会保留为只读");
    expect(lines[2]).toContain("写入机器已移除");
    expect(lines[3]).toContain("清除它保存的这个账号");
    expect(lines[3]).toContain("bosun sign-out");
    expect(lines[3]).toContain("bosun join");
    expect(removedText("Mac mini", "complete")).toBe("已移除 Mac mini，线程密钥已轮换。");
    expect(removedText("Mac mini", "pending")).toBe("已移除 Mac mini，线程密钥还在轮换。");
  });
});
