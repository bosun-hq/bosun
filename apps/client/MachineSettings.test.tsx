// Settings → 机器: rename, 接单权限, 自动接受来自, 终端 and 移除这台机器 bound to the signed machine commands (#554, protocol §5.13),
// on a scripted source (testing/MachineSettingsApp.tsx):
//   nsh test MachineSettings.test.tsx
// The pure rules (which control is offered, patches, revisions, every refusal's wording) are in tests/client-machines, which CI's
// `bun test` runs; the real signed bodies are checked there too (machine-settings-signed.test.ts). This file checks the page: what
// is enabled, the exact call each control makes, that nothing shows before the machine's own inventory, and every refusal's line.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { editFailureMessages, removeFailureMessages } from "./src/data/machine-settings";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/MachineSettingsApp.tsx", { platform: "macos", width: 1440, height: 1100, host: { params }, clock: {} });
const sent = (app: App) => app.texts().filter(text => text.startsWith("call ")).map(text => text.slice(5));
const policyCall = (patch: unknown, ifRevision = 4, machine = "mac-mini") =>
  JSON.stringify({ op: "machine_task_policy_set", machine, patch, ifRevision });
const choose = async (app: App, id: string, value: string) => {
  await app.press(`id:${id}`);
  await app.press(`id:${id}:${value}`);
};
const ready = async (params: Record<string, string> = {}) => {
  const app = await launch(params);
  await app.waitFor("id:settings-machine-page");
  await app.waitFor("id:settings-intake-policy");
  return app;
};

test("a machine that advertised its settings shows them, with every control enabled", async () => {
  const app = await ready();
  await app.waitFor("id:settings-intake-policy >> text:需要你批准");
  expect(app.shows("id:settings-intake-mode >> text:需审批")).toBe(true);
  expect(app.shows("id:settings-intake-projects >> text:只限已登记项目")).toBe(true);
  expect(app.texts()).toContain("已登记 3 个项目。也可以在机器上运行");
  for (const id of ["settings-machine-rename", "settings-intake-policy", "settings-intake-mode", "settings-intake-projects",
    "settings-intake-auto:dev-vm", "settings-intake-auto:macbook", "settings-terminal-policy", "settings-machine-remove"]) {
    expect(app.enabled(`id:${id}`)).toBe(true);
  }
  // dev-vm has an explicit accept rule; macbook follows the default (ask); the board's line says so. A machine whose own
  // inventory has no settings (legacy) is a dash, never an off switch.
  expect(app.texts()).toContain("每次都需要你批准");
  expect(app.shows("id:settings-intake-auto:legacy")).toBe(true);
  expect(app.texts().filter(text => text === "—").length).toBe(0);
  expect(app.shows("id:settings-terminal-policy")).toBe(true);
  expect(app.texts()).toContain("终端");
  expect(app.texts()).toContain("开启后，同一账号的客户端可以自动在这台机器所有已登记的项目里打开终端。");
  expect(app.texts()).toContain("审批只认你客户端设备的签名，父 Agent 和服务端都不能代你批准。");
  expect(sent(app)).toEqual([]);
});

test("a machine that did not advertise machineSettings keeps the disabled dashes and offers no terminal section", async () => {
  const app = await ready({ machine: "legacy" });
  expect(app.shows("id:settings-intake-policy >> text:—")).toBe(true);
  expect(app.shows("id:settings-intake-mode >> text:—")).toBe(true);
  expect(app.shows("id:settings-intake-projects >> text:—")).toBe(true);
  for (const id of ["settings-machine-rename", "settings-intake-policy", "settings-intake-mode", "settings-intake-projects"]) {
    expect(app.enabled(`id:${id}`)).toBe(false);
  }
  expect(app.shows("id:settings-intake-auto:dev-vm")).toBe(true);
  expect(app.texts().filter(text => text === "—").length).toBe(6);
  expect(app.shows("id:settings-terminal-policy")).toBe(false);
  expect(app.texts()).not.toContain("终端");
  // Removal is a local revoke of the account membership: it does not depend on the machine's inventory.
  expect(app.enabled("id:settings-machine-remove")).toBe(true);
});

test("without a signing client every control is disabled and removal is too", async () => {
  const app = await ready({ ops: "none" });
  for (const id of ["settings-machine-rename", "settings-intake-policy", "settings-intake-mode", "settings-intake-projects",
    "settings-intake-auto:dev-vm", "settings-terminal-policy", "settings-machine-remove"]) {
    expect(app.enabled(`id:${id}`)).toBe(false);
  }
  // The last verified values are still drawn, not dashes.
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);
});

test("a device list that is behind or frozen disables every control that signs", async () => {
  for (const conn of ["behind", "frozen"]) {
    const app = await launch({ conn });
    await app.waitFor("id:settings-intake-policy >> text:需要你批准");
    // The connection state arrives after the first paint.
    await app.waitUntil(() => !app.enabled("id:settings-machine-rename"));
    for (const id of ["settings-machine-rename", "settings-intake-policy", "settings-intake-mode", "settings-intake-projects",
      "settings-intake-auto:dev-vm", "settings-terminal-policy", "settings-machine-remove"]) {
      expect(app.enabled(`id:${id}`)).toBe(false);
    }
    app.dispose();
  }
});

test("an offline machine takes no edit but can still be removed", async () => {
  const app = await ready({ machine: "macbook" });
  for (const id of ["settings-machine-rename", "settings-intake-policy", "settings-intake-mode", "settings-intake-projects", "settings-terminal-policy"]) {
    expect(app.enabled(`id:${id}`)).toBe(false);
  }
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);
  expect(app.enabled("id:settings-machine-remove")).toBe(true);
});

test("a local ceiling stricter than the cap is said once, and the terminal override is named", async () => {
  const app = await ready({ localcap: "read_only", override: "disabled" });
  expect(app.texts()).toContain("这台机器本机的上限是只读，实际不会超过它。");
  expect(app.texts()).toContain("这台机器本机已设为禁用，优先于这里的设置。");
  const plain = await ready();
  expect(plain.shows("id:settings-intake-local-cap")).toBe(false);
  expect(plain.shows("id:settings-terminal-override")).toBe(false);
});

test("接受其他机器派来的任务 signs the default decision with the revision on screen, and the value follows only the inventory", async () => {
  const app = await ready({ publish: "never" });
  await choose(app, "settings-intake-policy", "accept");
  await app.waitFor("id:settings-machine-note:decision");
  expect(sent(app)).toEqual([policyCall({ default: { decision: "accept" } })]);
  // The machine accepted the edit, but its inventory has not changed: the page still shows what the machine reported.
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);
  expect(app.shows("id:settings-intake-policy >> text:自动接受")).toBe(false);
  expect(app.texts()).toContain("等待机器确认…");
  // While one edit waits, nothing else can be signed against the same revision.
  expect(app.enabled("id:settings-intake-mode")).toBe(false);
  expect(app.enabled("id:settings-machine-rename")).toBe(false);
  // The machine never confirms: the wait ends and says so, still without showing a new value.
  await app.clock!.runFor(31_000);
  await app.waitFor("text:机器还没有确认，显示的仍是它上次报告的设置。");
  expect(app.shows("id:settings-intake-policy >> text:需要你批准")).toBe(true);
  expect(app.enabled("id:settings-intake-mode")).toBe(true);
});

test("the new value appears when the machine publishes it, and the next edit uses the new revision", async () => {
  const app = await ready();
  await choose(app, "settings-intake-policy", "accept");
  await app.waitFor("id:settings-intake-policy >> text:自动接受");
  expect(app.shows("id:settings-machine-note:decision")).toBe(false);
  await choose(app, "settings-intake-mode", "read_only");
  await app.waitFor("id:settings-intake-mode >> text:只读");
  expect(sent(app)).toEqual([
    policyCall({ default: { decision: "accept" } }, 4),
    policyCall({ cap: "read_only" }, 5),
  ]);
});

test("子任务最高运行模式 signs the cap, and a wider mode is a client-signed widening, not a default", async () => {
  const app = await ready();
  await choose(app, "settings-intake-mode", "full_access");
  await app.waitFor("id:settings-intake-mode >> text:完全放行");
  expect(sent(app)).toEqual([policyCall({ cap: "full_access" })]);
});

test("允许的工作目录 offers the registered projects by name and signs their ids", async () => {
  const app = await ready();
  await app.press("id:settings-intake-projects");
  expect(app.shows("id:settings-intake-projects:all")).toBe(true);
  expect(app.shows("id:settings-intake-projects:project:prj_pay")).toBe(true);
  expect(app.shows("text:只用“pay-gateway”")).toBe(true);
  expect(app.shows("text:只用“docs”")).toBe(true);
  // Another machine's project is not offered, and no id is ever drawn.
  expect(app.shows("text:只用“vm-only”")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("prj_");
  await app.press("id:settings-intake-projects:project:prj_docs");
  await app.waitFor("id:settings-intake-projects >> text:只用“docs”");
  expect(sent(app)).toEqual([policyCall({ default: { projects: ["prj_docs"] } })]);
  await choose(app, "settings-intake-projects", "all");
  await app.waitFor("id:settings-intake-projects >> text:只限已登记项目");
  expect(sent(app)[1]).toBe(policyCall({ default: { projects: "all" } }, 5));
});

test("自动接受来自 signs one peer rule; off is 每次都需要你批准, never reject", async () => {
  const app = await ready();
  await app.press("id:settings-intake-auto:macbook");
  await app.waitUntil(() => sent(app).length === 1);
  expect(sent(app)).toEqual([policyCall({ peer: { source: "macbook", decision: "accept" } })]);
  await app.waitUntil(() => app.enabled("id:settings-intake-auto:dev-vm"));
  await app.press("id:settings-intake-auto:dev-vm");
  await app.waitUntil(() => sent(app).length === 2);
  expect(sent(app)[1]).toBe(policyCall({ peer: { source: "dev-vm", decision: "ask" } }, 5));
});

test("the terminal switch signs account or disabled against the terminal revision", async () => {
  const app = await ready();
  await app.press("id:settings-terminal-policy");
  await app.waitUntil(() => sent(app).length === 1);
  expect(sent(app)).toEqual([JSON.stringify({ op: "terminal_policy_set", machine: "mac-mini", mode: "disabled", ifRevision: 7 })]);
  await app.waitUntil(() => app.enabled("id:settings-terminal-policy"));
  await app.press("id:settings-terminal-policy");
  await app.waitUntil(() => sent(app).length === 2);
  expect(sent(app)[1]).toBe(JSON.stringify({ op: "terminal_policy_set", machine: "mac-mini", mode: "account", ifRevision: 8 }));
});

test("重命名 signs the trimmed name with the label revision, and the header changes only with the inventory", async () => {
  const app = await ready({ publish: "never" });
  await app.press("id:settings-machine-rename");
  await app.waitFor("id:settings-rename-dialog");
  // Nothing to save while the name is unchanged.
  expect(app.enabled("id:settings-rename-save")).toBe(false);
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "  Studio  ");
  await app.press("id:settings-rename-save");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });
  expect(sent(app)).toEqual([JSON.stringify({ op: "machine_rename", machine: "mac-mini", name: "Studio", ifRevision: 2 })]);
  expect(app.texts().filter(text => text === "Mac mini").length).toBeGreaterThan(0);
  expect(app.texts()).not.toContain("Studio");
  expect(app.shows("id:settings-machine-note:rename")).toBe(true);
  expect(app.texts()).toContain("等待机器确认…");
});

test("重命名 of a machine with no name starts empty, never with the stand-in word, and an empty or unchanged field signs nothing", async () => {
  const app = await ready({ unnamed: "1" });
  // The page calls the machine 另一台机器; the field does not start with it.
  expect(app.texts()).toContain("另一台机器");
  await app.press("id:settings-machine-rename");
  await app.waitFor("id:settings-rename-dialog");
  expect(app.value("id:settings-rename-input")).toBe("");
  expect(app.enabled("id:settings-rename-save")).toBe(false);
  // Enter on the empty field and a blank name send nothing.
  await app.submit("id:settings-rename-input");
  await app.type("id:settings-rename-input", "   ");
  expect(app.enabled("id:settings-rename-save")).toBe(false);
  await app.submit("id:settings-rename-input");
  expect(sent(app)).toEqual([]);
  // Cancelling the dialog changes nothing either, and a real name signs as usual.
  await app.clear("id:settings-rename-input");
  await app.press("id:settings-rename-cancel");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });
  expect(sent(app)).toEqual([]);
  await app.press("id:settings-machine-rename");
  await app.type("id:settings-rename-input", "Studio");
  await app.press("id:settings-rename-save");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });
  expect(sent(app)).toEqual([JSON.stringify({ op: "machine_rename", machine: "mac-mini", name: "Studio", ifRevision: 2 })]);
});

test("重命名 of a machine that has a name starts with that name, and saving it unchanged signs nothing", async () => {
  const app = await ready();
  await app.press("id:settings-machine-rename");
  await app.waitFor("id:settings-rename-dialog");
  expect(app.value("id:settings-rename-input")).toBe("Mac mini");
  expect(app.enabled("id:settings-rename-save")).toBe(false);
  await app.submit("id:settings-rename-input");
  expect(sent(app)).toEqual([]);
});

test("the new name appears when the machine publishes it", async () => {
  const app = await ready();
  await app.press("id:settings-machine-rename");
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "Studio");
  await app.press("id:settings-rename-save");
  await app.waitUntil(() => app.texts().includes("Studio") && !app.texts().includes("Mac mini"));
  expect(app.shows("id:settings-machine-note:rename")).toBe(false);
});

test("a rename the machine refuses stays in the dialog with the reason, and keeps the typed name", async () => {
  const app = await ready({ reply: "not_client" });
  await app.press("id:settings-machine-rename");
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "Studio");
  await app.press("id:settings-rename-save");
  await app.waitFor("id:settings-machine-note:rename");
  expect(app.shows("id:settings-rename-dialog")).toBe(true);
  expect(app.texts()).toContain(editFailureMessages.not_client);
  expect(app.value("id:settings-rename-input")).toBe("Studio");
  expect(app.texts().filter(text => text === "Mac mini").length).toBeGreaterThan(0);
  expect(app.texts()).not.toContain("Studio");
});

const refusals: [string, keyof typeof editFailureMessages][] = [
  ["not_client", "not_client"], ["fork", "fork"], ["missing_checkpoint", "missing_checkpoint"], ["list_behind", "list_behind"],
  ["wrong_account", "wrong_account"], ["expired", "expired"], ["invalid", "invalid"], ["unavailable", "unavailable"], ["busy", "busy"],
  ["unsupported", "unsupported"], ["internal", "internal"], ["notsent", "not_sent"], ["disconnected", "disconnected"], ["unknown", "unknown"],
];
for (const [reply, kind] of refusals) {
  test(`a policy edit refused as ${reply} says so next to the control and keeps the old value`, async () => {
    const app = await ready({ reply });
    await choose(app, "settings-intake-mode", "read_only");
    await app.waitFor("id:settings-machine-note:mode");
    expect(app.texts()).toContain(editFailureMessages[kind]);
    expect(app.shows("id:settings-intake-mode >> text:需审批")).toBe(true);
    expect(app.shows("id:settings-intake-mode >> text:只读")).toBe(false);
    // Nothing waits for an inventory that was never going to come: the control is usable again.
    expect(app.enabled("id:settings-intake-mode")).toBe(true);
    // The line belongs to the control that was edited.
    expect(app.shows("id:settings-machine-note:decision")).toBe(false);
  });
}

test("an uncertain edit is never shown as saved, and is not worded as a plain failure", async () => {
  const app = await ready({ reply: "unknown" });
  await app.press("id:settings-terminal-policy");
  await app.waitFor("id:settings-machine-note:terminal");
  expect(app.texts()).toContain(editFailureMessages.unknown);
  expect(app.texts()).not.toContain(editFailureMessages.failed);
  expect(app.shows("id:settings-terminal-policy")).toBe(true);
});

test("a stale revision reloads the policy and says what changed", async () => {
  const app = await ready({ reply: "stale", bump: "1" });
  await choose(app, "settings-intake-mode", "read_only");
  await app.waitFor("text:接单权限在你修改之前已被改动：接受其他机器派来的任务：需要你批准 → 自动接受。这次修改没有保存，显示的是最新设置，确认后再改。");
  // The page now shows the latest settings, not the edit.
  expect(app.shows("id:settings-intake-policy >> text:自动接受")).toBe(true);
  expect(app.shows("id:settings-intake-mode >> text:需审批")).toBe(true);
});

test("a stale revision before the newer inventory arrives says the settings are being read again", async () => {
  const app = await ready({ reply: "stale" });
  await choose(app, "settings-intake-mode", "read_only");
  await app.waitFor("text:机器上的设置已经被改动，正在读取最新设置。这次修改没有保存。");
});

test("移除这台机器 opens a confirmation that names the machine, and cancelling sends nothing", async () => {
  const app = await ready();
  await app.press("id:settings-machine-remove");
  await app.waitFor("id:settings-machine-remove-dialog");
  const dialog = app.texts().join("\n");
  expect(dialog).toContain("移除 Mac mini？");
  expect(dialog).toContain("从你的账号里撤销 Mac mini");
  expect(dialog).toContain("线程密钥会轮换");
  expect(dialog).toContain("写入机器已移除");
  expect(dialog).toContain("bosun sign-out");
  expect(sent(app)).toEqual([]);
  await app.press("id:settings-machine-remove-cancel");
  expect(app.shows("id:settings-machine-remove-dialog")).toBe(false);
  expect(sent(app)).toEqual([]);
  expect(app.shows("id:settings-machine-page")).toBe(true);
});

test("confirming signs one removal of exactly that machine; the machine is gone only when the revoke is verified", async () => {
  const app = await ready();
  await app.press("id:settings-machine-remove");
  await app.press("id:settings-machine-remove-confirm");
  await app.waitFor("id:settings-machine-removed");
  expect(sent(app)).toEqual([JSON.stringify({ op: "machine_remove", machine: "mac-mini" })]);
  expect(app.texts()).toContain("已移除 Mac mini，线程密钥已轮换。");
  // The page behind has fallen back to another machine; the result is still on screen.
  expect(app.shows("id:settings-machine-page")).toBe(true);
  expect(app.texts()).not.toContain("等待机器确认…");
  await app.press("id:settings-machine-remove-done");
  expect(app.shows("id:settings-machine-remove-dialog")).toBe(false);
});

test("a revoke whose key rotation is still running says so", async () => {
  const app = await ready({ remove: "revoked_pending" });
  await app.press("id:settings-machine-remove");
  await app.press("id:settings-machine-remove-confirm");
  await app.waitFor("id:settings-machine-removed");
  expect(app.texts()).toContain("已移除 Mac mini，线程密钥还在轮换。");
});

test("a removal that is submitted but not verified is not reported as removed", async () => {
  const app = await ready({ remove: "pending" });
  await app.press("id:settings-machine-remove");
  await app.press("id:settings-machine-remove-confirm");
  await app.waitFor("id:settings-machine-remove-error");
  expect(app.texts()).toContain(removeFailureMessages.pending);
  expect(app.shows("id:settings-machine-removed")).toBe(false);
  expect(app.texts()).not.toContain("已移除");
  // Nothing to repeat: a second revoke would only duplicate the one that is waiting.
  expect(app.shows("id:settings-machine-remove-confirm")).toBe(false);
});

const removals: [string, keyof typeof removeFailureMessages, boolean][] = [
  ["fork", "fork", false], ["list_behind", "list_behind", true], ["cutoff", "cutoff_unrepresentable", false],
  ["not_client", "not_client", false], ["unknown", "unknown", true],
];
for (const [remove, kind, retry] of removals) {
  test(`a removal that ends as ${remove} says so; ${retry ? "a repeat is offered" : "no repeat is offered"}`, async () => {
    const app = await ready({ remove });
    await app.press("id:settings-machine-remove");
    await app.press("id:settings-machine-remove-confirm");
    await app.waitFor("id:settings-machine-remove-error");
    expect(app.texts()).toContain(removeFailureMessages[kind]);
    expect(app.shows("id:settings-machine-remove-confirm")).toBe(retry);
    expect(app.shows("id:settings-machine-removed")).toBe(false);
    expect(sent(app).length).toBe(1);
    expect(app.shows("id:settings-machine-remove-dialog")).toBe(true);
  });
}

test("a removal in flight cannot be pressed twice or dismissed", async () => {
  const app = await ready({ delay: "400" });
  await app.press("id:settings-machine-remove");
  await app.press("id:settings-machine-remove-confirm");
  await app.waitFor("text:正在移除…");
  await app.press("id:settings-machine-remove-confirm");
  expect(app.enabled("id:settings-machine-remove-cancel")).toBe(false);
  await app.waitFor("id:settings-machine-removed");
  expect(sent(app).length).toBe(1);
});

// ---- Dialogs and menus stay bound to what they were opened for ---------------------------------------------------------

test("a rename dialog never signs for another machine when the page moves on while it is open", async () => {
  const app = await ready();
  await app.press("id:settings-machine-rename");
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "Studio");
  // Another client removes mac-mini: the page falls back to the next machine (dev-vm) with the dialog still up.
  await app.keyboard.press("alt+m");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });
  expect(sent(app)).toEqual([]);
  expect(app.shows("id:settings-machine-page")).toBe(true);
  // The next rename starts from the machine now shown, not from the name typed for the old one.
  await app.press("id:settings-machine-rename");
  expect(app.value("id:settings-rename-input")).toBe("dev-vm");
});

test("a stale rename does not list policy differences that have nothing to do with the name", async () => {
  const app = await ready({ reply: "stale", bump: "both" });
  await app.press("id:settings-machine-rename");
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "Studio");
  await app.press("id:settings-rename-save");
  await app.waitFor("text:名称在你修改之前已被改动。这次修改没有保存，显示的是最新设置，确认后再改。");
  expect(app.texts().join("\n")).not.toContain("接受其他机器派来的任务：");
});

test("a menu opened before a newer inventory arrived cannot sign on top of it", async () => {
  const app = await ready();
  await app.press("id:settings-intake-mode");
  // Another client changes the policy (revision 5) while the menu is open.
  await app.keyboard.press("alt+p");
  await app.press("id:settings-intake-mode:read_only");
  await app.waitFor("id:settings-machine-note:mode");
  expect(sent(app)).toEqual([]);
  expect(app.texts().join("\n")).toContain("接受其他机器派来的任务：需要你批准 → 自动接受");
  expect(app.shows("id:settings-intake-mode >> text:需审批")).toBe(true);
  // A menu opened afterwards answers the new revision.
  await choose(app, "settings-intake-mode", "read_only");
  await app.waitUntil(() => sent(app).length === 1);
  expect(sent(app)).toEqual([policyCall({ cap: "read_only" }, 5)]);
});

test("dropping the account connection while a rename dialog is open stops it from signing", async () => {
  const app = await ready();
  await app.press("id:settings-machine-rename");
  await app.clear("id:settings-rename-input");
  await app.type("id:settings-rename-input", "Studio");
  expect(app.enabled("id:settings-rename-save")).toBe(true);
  await app.keyboard.press("alt+d");
  await app.waitUntil(() => !app.enabled("id:settings-rename-save"));
  await app.submit("id:settings-rename-input");
  expect(sent(app)).toEqual([]);
});

test("dropping the account connection while the removal dialog is open stops it from signing", async () => {
  const app = await ready();
  await app.press("id:settings-machine-remove");
  await app.keyboard.press("alt+d");
  await app.waitFor("text:未连接");
  await app.press("id:settings-machine-remove-confirm");
  expect(sent(app)).toEqual([]);
  expect(app.shows("id:settings-machine-removed")).toBe(false);
});

test("removing the only machine says so first, and the result stays on screen after the page is gone", async () => {
  const app = await ready({ only: "1" });
  await app.press("id:settings-machine-remove");
  await app.waitFor("id:settings-machine-remove-dialog");
  expect(app.texts().join("\n")).toContain("Mac mini 是账号里的最后一台机器，移除后设置里不再有机器");
  await app.press("id:settings-machine-remove-confirm");
  await app.waitFor("id:settings-machine-removed");
  expect(app.texts()).toContain("已移除 Mac mini，线程密钥已轮换。");
  // The machine page is gone with the machine; the dialog is not.
  expect(app.shows("id:settings-machine-page")).toBe(false);
  expect(app.texts()).toContain("还没有连接机器");
  await app.press("id:settings-machine-remove-done");
  expect(app.shows("id:settings-machine-remove-dialog")).toBe(false);
  expect(sent(app)).toEqual([JSON.stringify({ op: "machine_remove", machine: "mac-mini" })]);
});

test("a machine that is not the last one gets no last-machine line", async () => {
  const app = await ready();
  await app.press("id:settings-machine-remove");
  await app.waitFor("id:settings-machine-remove-dialog");
  expect(app.texts().join("\n")).not.toContain("最后一台机器");
});

// The switches are controlled by the machine's inventory (`checked` is a pure function of it), and a native capture showed a
// switch stays put while an edit waits. nsh's headless API cannot read a Switch's checked state, so no test asserts it after a
// refusal, while an edit waits, or after an uncertain result.

test("installed runtimes keep selection and enablement independent", async () => {
  const app = await ready({ runtimes: "1" });
  expect(app.shows("id:settings-runtime:mac-mini:codex")).toBe(false);
  await app.press("id:settings-nav:runtimes");
  expect(app.shows("id:runtime-detail:codex")).toBe(false);
  await app.press("id:settings-runtime:mac-mini:codex");
  await app.waitFor("id:runtime-detail:codex");
  expect(app.shows("id:settings-runtime:mac-mini:claude >> text:已停用")).toBe(true);
  await app.press("id:runtime-enabled:mac-mini:claude");
  expect(app.shows("id:runtime-detail:codex")).toBe(true);
  expect(sent(app)).toContain(JSON.stringify({ id: "mac-mini", runtime: "claude", enabled: true, revision: 4 }));
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:runtime-detail:claude");
  await app.press("id:runtime-refresh");
  await app.waitFor("text:检查时间：刚刚");
});
