// The pure side of project deregistration (§5.2.3, #730): the closed body, the failure mapping, the strict reply reader,
// the machine capability read from a signed inventory, and what the directory does with a removal.
import { describe, expect, test } from "bun:test";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory";
import {
  parseProjectRemoveReply, projectRemoveBody, projectRemoveFailure, PROJECT_REMOVE_DEADLINE_MAX_MS, PROJECT_REMOVE_DEADLINE_MS,
  type RemoveProjectOutcome,
} from "../../apps/client/src/data/project-removal";

const PROJECT = "prj_proj1";
const common = { op: "command_result", replyTo: "cmd_abc", at: 5, ckpt: { account: "acc_x", seq: 1, hash: "h" } };
const removed = { ...common, outcome: "accepted", disposition: "applied", project: PROJECT, removed: true, already: false };

describe("projectRemoveBody", () => {
  test("is closed: op, the registry id and an integer deadline under the machine's 300 s limit", () => {
    expect(projectRemoveBody(PROJECT, 1_700_000_000_000.9)).toEqual({ op: "project_remove", project: PROJECT, expiresAt: 1_700_000_000_000 + PROJECT_REMOVE_DEADLINE_MS });
    expect(PROJECT_REMOVE_DEADLINE_MS).toBeLessThan(PROJECT_REMOVE_DEADLINE_MAX_MS);
  });

  test("refuses anything that is not a registry id", () => {
    for (const project of ["", "Berth", "prj_", "prj_A", "/Users/me/code", "thr_a", `prj_${"a".repeat(61)}`]) expect(() => projectRemoveBody(project, 1)).toThrow();
    expect(() => projectRemoveBody(PROJECT, Number.NaN)).toThrow();
  });
});

describe("projectRemoveFailure", () => {
  test("before signing nothing can have reached the machine", () => {
    expect(projectRemoveFailure({ code: "fork" }, false)).toEqual({ kind: "paused" });
    expect(projectRemoveFailure({ code: "list_behind" }, false)).toEqual({ kind: "behind" });
    expect(projectRemoveFailure(new Error("boom"), false)).toEqual({ kind: "not_sent" });
  });

  test("a signed refusal is definite; no authenticated answer after signing is uncertain", () => {
    expect(projectRemoveFailure({ result: { outcome: "rejected", reason: "busy" } })).toEqual({ kind: "busy" });
    for (const reason of ["fork", "missing_checkpoint", "not_client", "wrong_account", "list_behind"]) {
      expect(projectRemoveFailure({ result: { outcome: "rejected", reason } })).toEqual({ kind: "refused" });
    }
    expect(projectRemoveFailure({ result: { outcome: "rejected", reason: "internal_error" } })).toEqual({ kind: "failed" });
    expect(projectRemoveFailure({ result: { outcome: "indeterminate", reason: "delivery_unknown" } })).toEqual({ kind: "unknown" });
    expect(projectRemoveFailure({ code: "expired" })).toEqual({ kind: "unknown" });
    expect(projectRemoveFailure(new Error("x"))).toEqual({ kind: "unknown" });
    expect(projectRemoveFailure({ code: "not_sent" })).toEqual({ kind: "not_sent" });
  });
});

describe("parseProjectRemoveReply", () => {
  test("success echoes the project with removed and already as opposite booleans", () => {
    expect(parseProjectRemoveReply(removed, PROJECT)).toMatchObject({ outcome: "accepted", project: PROJECT, removed: true, already: false });
    expect(parseProjectRemoveReply({ ...removed, removed: false, already: true }, PROJECT)).toMatchObject({ removed: false, already: true });
    for (const body of [
      { ...removed, project: "prj_other" },
      { ...removed, project: undefined },
      { ...removed, already: true },
      { ...removed, removed: false },
      { ...removed, removed: undefined },
      { ...removed, already: "false" },
      { ...removed, disposition: "queued" },
      { ...removed, path: "/Users/me/code" },
      { ...removed, op: "scratch_remove" },
    ]) expect(() => parseProjectRemoveReply(JSON.parse(JSON.stringify(body)), PROJECT)).toThrow();
    expect(() => parseProjectRemoveReply(removed, undefined)).toThrow();
  });

  test("a rejection carries only the common fields; the one indeterminate answer is delivery_unknown", () => {
    expect(parseProjectRemoveReply({ ...common, outcome: "rejected", reason: "busy" }, PROJECT)).toMatchObject({ reason: "busy" });
    expect(parseProjectRemoveReply({ ...common, outcome: "rejected", reason: "novel" }, PROJECT)).toMatchObject({ reason: "internal_error" });
    expect(parseProjectRemoveReply({ ...common, outcome: "indeterminate", reason: "delivery_unknown" }, PROJECT)).toMatchObject({ outcome: "indeterminate" });
    expect(() => parseProjectRemoveReply({ ...common, outcome: "rejected", reason: "busy", project: PROJECT }, PROJECT)).toThrow();
    expect(() => parseProjectRemoveReply({ ...common, outcome: "indeterminate", reason: "busy" }, PROJECT)).toThrow();
  });
});

describe("the machine's capability and the directory's removal", () => {
  const machine = `dev_${"a".repeat(26)}`;
  const inventory = (extra: Record<string, unknown>) => ({ name: "Mini", at: 1, projects: [{ id: PROJECT, name: "Berth" }, { id: "prj_two", name: "Two" }], ...extra });
  const directory = (extra: Record<string, unknown>, send?: (machine: string, project: string) => Promise<RemoveProjectOutcome>) => {
    const dir = new MachineDirectory(undefined, undefined, send);
    dir.sync({ key: "k1", machines: [machine] } as never);
    dir.apply({ envelope: { author: machine, key: "k1", seq: 1 }, inventory: inventory(extra) } as never);
    return dir;
  };

  test("is advertised only by the literal true in the signed inventory", () => {
    expect(directory({ projectRemoval: true }).machines()[0]!.projectRemoval).toBe(true);
    for (const extra of [{}, { projectRemoval: "true" }, { projectRemoval: 1 }, { projectRemoval: false }, { threadDeletion: true }]) {
      expect(directory(extra).machines()[0]!.projectRemoval).toBeUndefined();
    }
  });

  test("without a signer the directory offers no removal", () => {
    expect(directory({ projectRemoval: true }).removeProject).toBeUndefined();
  });

  test("a machine that does not advertise it is never sent a command", async () => {
    const calls: string[] = [];
    const dir = directory({}, async (m, p) => { calls.push(`${m}/${p}`); return { kind: "removed" }; });
    expect(await dir.removeProject!(machine, PROJECT)).toEqual({ kind: "unsupported" });
    expect(calls).toEqual([]);
  });

  test("a machine the relay reports offline, one the account does not list, or a registration it does not hold is not sent a command", async () => {
    const calls: string[] = [];
    const dir = directory({ projectRemoval: true }, async (m, p) => { calls.push(`${m}/${p}`); return { kind: "removed" }; });
    dir.welcome([]);
    expect(await dir.removeProject!(machine, PROJECT)).toEqual({ kind: "offline" });
    dir.presence(machine, true);
    expect(await dir.removeProject!(`dev_${"b".repeat(26)}`, PROJECT)).toEqual({ kind: "not_target" });
    expect(await dir.removeProject!(machine, "prj_missing")).toEqual({ kind: "not_sent" });
    expect(calls).toEqual([]);
  });

  test("presence not known yet is not offline: the command is sent for exactly that registration", async () => {
    const calls: string[] = [];
    const dir = directory({ projectRemoval: true }, async (m, p) => { calls.push(`${m}/${p}`); return { kind: "busy" }; });
    expect(await dir.removeProject!(machine, "prj_two")).toEqual({ kind: "busy" });
    expect(calls).toEqual([`${machine}/prj_two`]);
    // Nothing was removed: both registrations are still listed.
    expect((await dir.projects()).map(project => project.id)).toEqual([PROJECT, "prj_two"]);
  });

  test("an uncertain or refused removal keeps the row; a confirmed one hides exactly that registration, even for an older inventory", async () => {
    let answer: RemoveProjectOutcome = { kind: "unknown" };
    const dir = directory({ projectRemoval: true }, async () => answer);
    expect(await dir.removeProject!(machine, PROJECT)).toEqual({ kind: "unknown" });
    expect((await dir.projects()).map(project => project.id)).toEqual([PROJECT, "prj_two"]);
    answer = { kind: "removed" };
    expect(await dir.removeProject!(machine, PROJECT)).toEqual({ kind: "removed" });
    expect((await dir.projects()).map(project => project.id)).toEqual(["prj_two"]);
    // A newer inventory that was published before the removal still names it: the confirmed absence wins.
    dir.apply({ envelope: { author: machine, key: "k1", seq: 2 }, inventory: inventory({ projectRemoval: true }) } as never);
    expect((await dir.projects()).map(project => project.id)).toEqual(["prj_two"]);
  });
});
