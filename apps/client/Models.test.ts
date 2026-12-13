import { expect, test } from "nsh/test";
import { readRuntimeSummaries } from "@bosun/identity";
import { runtimeDetails } from "./src/data/runtime-labels";
import { runtimeFacts } from "./src/ui/mobile/settings/settingsModel";
import type { Machine } from "./src/data/types";
import { codexProbeFailed, carriedChoice, choiceLabel, choiceParts, isValidChoice, installedRuntimes, previewMachine, runtimeCatalogs, validChoice, visibleRuntimes } from "./src/models";
import { modelCatalogs } from "./testing/modelCatalogs";

test("catalog changes revalidate runtime, model, effort and fast output", () => {
  expect(validChoice(modelCatalogs, { runtime: "Codex", model: "removed", effort: "bad", fast: true }))
    .toEqual({ runtime: "Codex", model: "sol", effort: "medium", fast: true });
  expect(validChoice(modelCatalogs, { runtime: "Claude Code", model: "haiku", effort: "max", fast: true }))
    .toEqual({ runtime: "Claude Code", model: "haiku" });
  expect(validChoice([modelCatalogs[0]!], { runtime: "Codex", model: "sol", effort: "max" }))
    .toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(validChoice([{ ...modelCatalogs[0]!, disabled: true }])).toBe(null);
  expect(isValidChoice(modelCatalogs, { runtime: "Codex", model: "removed" })).toBe(false);
  expect(isValidChoice(modelCatalogs, { runtime: "Codex", model: "luna", fast: false })).toBe(false);
});

test("live inventory rejects unhealthy or unavailable runtimes", () => {
  const catalogs = runtimeCatalogs({ id: "mini", name: "Mac mini", online: true, lastSeen: "", runtimes: [
    { id: "claude", version: "fixture", healthy: false, accountCount: 1, limits: [], login: "logged_out" },
    { id: "codex", version: "fixture", healthy: true, accountCount: 1, limits: [], login: "logged_in" },
  ] }, ["Claude Code"]);
  expect(catalogs.every(c => c.disabled)).toBe(true);
  expect(validChoice(catalogs)).toBe(null);
});

test("a missing machine or inventory never offers a model or effort from another machine", () => {
  const runtimes = ["Claude Code", "Codex"] as const;
  for (const machine of [null, mach("unknown", true, undefined), mach("unverified", true, null)]) {
    const pending = runtimeCatalogs(machine, [...runtimes], true);
    expect(pending).toEqual([]);
    expect(validChoice(pending)).toBe(null);
    expect(isValidChoice(pending, { runtime: "Codex" })).toBe(false);

    const settled = runtimeCatalogs(machine, [...runtimes]);
    expect(settled).toEqual([]);
    expect(validChoice(settled, { runtime: "Codex", model: "saved", effort: "high", fast: true })).toBe(null);
    expect(isValidChoice(settled, { runtime: "Codex" })).toBe(false);
    expect(choiceLabel({ runtime: "Codex", model: "saved" }, settled)).toBe("saved");
  }
});

test("a verified runtime default or model list can be used while other discovery pages are pending", () => {
  const machine: Machine = {
    ...mach("mini", true, null), inventorySeq: 1, runtimes: [
      rt("claude", "logged_out"),
      { ...rt("codex", "logged_in"), models: [
        { id: "native", label: "Native model", default: true, efforts: ["xhigh"] },
      ] },
    ],
  };
  const catalogs = runtimeCatalogs(machine, ["Claude Code", "Codex"], true);
  expect(catalogs.every(c => !c.loading)).toBe(true);
  expect(validChoice(catalogs)).toEqual({ runtime: "Codex", model: "native", effort: "xhigh" });
  const codex = validChoice(catalogs, { runtime: "Codex" });
  expect(codex).toEqual({ runtime: "Codex", model: "native", effort: "xhigh" });
  expect(choiceLabel(codex!, catalogs)).toBe("Native model 极高");
});

const rt = (id: "claude" | "codex" | "dsh", login: "logged_in" | "logged_out" | "unknown", healthy?: boolean) =>
  ({ id, version: null, login, accountCount: null, limits: [], ...(healthy !== undefined && { healthy }) });
const mach = (id: string, online: boolean, runtimes: ReturnType<typeof rt>[] | null | undefined): Machine =>
  ({ id, name: id, online, lastSeen: "", ...(runtimes !== undefined && { runtimes }) });

test("a failed Codex probe can be retried without becoming an available model or an account", () => {
  const failed = { ...rt("codex", "unknown"), loginProbeFailed: true as const };
  const host = mach("mini", true, [failed]);
  expect(codexProbeFailed(host)).toBe(true);
  expect(previewMachine([host], null, null)?.id).toBe("mini");
  expect(validChoice(runtimeCatalogs(host, ["Codex"]))).toBe(null);
  expect(visibleRuntimes(host)).toEqual([]);
  for (const row of [{ ...failed, login: "logged_out" as const }, { ...failed, apiKeyAuth: true as const }, rt("codex", "unknown")]) {
    expect(codexProbeFailed(mach("mini", true, [row]))).toBe(false);
  }
  host.machineSettings = { daemonVersion: "test", registeredProjects: 0, labelRevision: 0,
    runtimePreferences: { revision: 5, disabled: ["codex"] } };
  expect(codexProbeFailed(host)).toBe(false);
});

test("runtime visibility requires login and excludes disabled, unhealthy or blocked runtimes", () => {
  expect(installedRuntimes(mach("a", true, [rt("claude", "logged_in"), rt("codex", "logged_in", true), rt("dsh", "logged_in", false)])))
    .toEqual(["Claude Code", "Codex"]);
  expect(installedRuntimes(mach("a", true, [rt("claude", "logged_out"), rt("codex", "unknown")]))).toEqual([]);
  const removed = { ...rt("claude", "logged_in"), installed: false };
  expect(installedRuntimes(mach("a", true, [removed]))).toEqual([]);
  const disabled = mach("a", true, [rt("claude", "logged_in"), rt("dsh", "logged_in"), rt("codex", "logged_in")]);
  disabled.machineSettings = { daemonVersion: "test", registeredProjects: 0, labelRevision: 0,
    runtimePreferences: { revision: 4, disabled: ["claude"] } };
  expect(installedRuntimes(disabled)).toEqual(["Codex"]);
  expect(runtimeCatalogs(disabled, ["Claude Code", "DSH", "Codex"]).map(c => c.runtime)).toEqual(["Codex"]);
  expect(installedRuntimes(mach("a", true, null))).toEqual([]);
  expect(installedRuntimes(mach("a", true, undefined))).toEqual([]);
  expect(installedRuntimes(null)).toEqual([]);
});

test("only explicit healthy Codex API-key sign-in unlocks model selection without subscription usage", () => {
  const row = { ...rt("codex", "unknown", true), apiKeyAuth: true };
  const machine = mach("api", true, []);
  machine.runtimes = readRuntimeSummaries([row]);
  expect(installedRuntimes(machine)).toEqual(["Codex"]);
  expect(validChoice(runtimeCatalogs(machine, ["Codex"]))).toEqual({ runtime: "Codex" });
  expect(visibleRuntimes(machine)).toEqual([]);
  expect(machine.runtimes?.[0]?.accountCount).toBeNull();
  expect(runtimeDetails(machine.runtimes![0]!)).toContain("API 密钥授权");
  expect(runtimeFacts(machine, "codex", 0).login).toBe("API 密钥授权");
  for (const change of [{ apiKeyAuth: false }, { apiKeyAuth: "true" }, { login: "logged_out" },
    { login: undefined }, { healthy: false }, { id: "claude" }]) {
    machine.runtimes = readRuntimeSummaries([{ ...row, ...change }]);
    expect(installedRuntimes(machine)).toEqual([]);
  }
  machine.runtimes = readRuntimeSummaries([row]);
  machine.machineSettings = { daemonVersion: "test", registeredProjects: 0, labelRevision: 0,
    runtimePreferences: { revision: 5, disabled: ["codex"] } };
  expect(installedRuntimes(machine)).toEqual([]);
});

test("before a project is chosen the composer previews a machine that can actually start a thread", () => {
  const ok = [rt("claude", "logged_in")];
  const machines = [mach("off", false, ok), mach("out", true, [rt("claude", "logged_out")]), mach("a", true, ok), mach("b", true, ok)];
  // The first reachable machine with a usable runtime, ignoring signed-out runtimes.
  expect(previewMachine(machines, null, null)?.id).toBe("a");
  // The pick is kept while it still qualifies, so a machine earlier in the list coming online does not take over.
  expect(previewMachine([mach("early", true, ok), ...machines.slice(2)], null, "b")?.id).toBe("b");
  expect(previewMachine(machines, null, "gone")?.id).toBe("a");
  expect(previewMachine([mach("a", true, [rt("claude", "logged_out")]), mach("b", true, ok)], null, "a")?.id).toBe("b");
  // The palette's machine filter wins, offline or not: its inventory is still the truth about it.
  expect(previewMachine(machines, "off", "a")?.id).toBe("off");
  expect(previewMachine(machines, "missing", "a")).toBe(null);
  // Nothing usable anywhere: no machine, so no runtime is shown.
  expect(previewMachine([mach("bad", true, [rt("codex", "logged_in", false)])], null, null)).toBe(null);
  expect(previewMachine([], null, null)).toBe(null);
  // No online machine has one (startup, presence not known yet): the first offline machine that does.
  expect(previewMachine([mach("out", false, [rt("claude", "logged_out")]), mach("off", false, ok), mach("off2", false, ok)], null, null)?.id).toBe("off");
});

test("a choice is carried to another machine only when its catalog has that runtime and model", () => {
  const choice = { runtime: "Claude Code" as const, model: "sonnet", effort: "high" };
  expect(carriedChoice(modelCatalogs, choice)).toEqual(choice);
  expect(carriedChoice(modelCatalogs, { runtime: "Claude Code", model: "gone" })).toBe(undefined);
  expect(carriedChoice([{ ...modelCatalogs[0]!, disabled: true }, modelCatalogs[1]!], choice)).toBe(undefined);
  expect(carriedChoice([modelCatalogs[1]!], choice)).toBe(undefined);
  expect(carriedChoice(modelCatalogs, { runtime: "Codex" })).toBe(undefined);
  expect(carriedChoice(modelCatalogs, undefined)).toBe(undefined);
});

test("choiceLabel joins the model and its effort with a space, or the given separator", () => {
  const choice = { runtime: "Claude Code" as const, model: "sonnet", effort: "high" };
  expect(choiceLabel(choice, modelCatalogs)).toBe("Sonnet 5.5 高");
  expect(choiceLabel(choice, modelCatalogs, " · ")).toBe("Sonnet 5.5 · 高");
  expect(choiceLabel({ runtime: "Codex" }, modelCatalogs, " · ")).toBe("Codex 默认模型");
  // The model button dims the effort, so it needs the two halves apart.
  expect(choiceParts(choice, modelCatalogs)).toEqual({ name: "Sonnet 5.5", effort: "高" });
  expect("effort" in choiceParts({ runtime: "Codex" }, modelCatalogs)).toBe(false);
  expect(choiceParts({ runtime: "Codex" }, modelCatalogs).name).toBe("Codex 默认模型");
  // A model id the catalog does not list shows as itself, with no effort.
  const unknown = choiceParts({ runtime: "Claude Code", model: "gone", effort: "high" }, modelCatalogs);
  expect(unknown.name).toBe("gone");
  expect("effort" in unknown).toBe(false);
  // An effort the model does not list is dropped, not shown by its id.
  const stale = choiceParts({ runtime: "Claude Code", model: "sonnet", effort: "ultra" }, modelCatalogs);
  expect(stale.name).toBe("Sonnet 5.5");
  expect("effort" in stale).toBe(false);
  // A model without an effort list has none to show, even if the choice carries one.
  const plain = choiceParts({ runtime: "Claude Code", model: "haiku", effort: "high" }, modelCatalogs);
  expect(plain.name).toBe("Haiku 5.5");
  expect("effort" in plain).toBe(false);
  // The label is the two halves joined.
  expect(choiceLabel({ runtime: "Claude Code", model: "haiku", effort: "high" }, modelCatalogs)).toBe("Haiku 5.5");
  // Preserving a thread's signed effort keeps known and unknown labels when the catalog is empty or stale.
  expect(choiceParts({ runtime: "Claude Code", model: "gone", effort: "low" }, modelCatalogs, true)).toEqual({ name: "gone", effort: "低" });
  expect(choiceLabel({ runtime: "Claude Code", model: "gone", effort: "low" }, [], " ", true)).toBe("gone 低");
  expect(choiceLabel({ runtime: "Claude Code", model: "sonnet", effort: "ultra" }, modelCatalogs, " ", true)).toBe("Sonnet 5.5 ultra");
});
