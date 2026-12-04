// Project-less new threads on the client (#297, §5.2.1): when 无项目 is offered, on which machine, and how a refusal
// reads. The module has no UI imports and apps/client is ignored by `bun test` (bunfig.toml), so this file lives here.
import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import type { Machine } from "../../apps/client/src/data/types";
import { advertisesScratch, isScratchHeader, SCRATCH_LABEL, scratchFailedText, scratchGroupKey, scratchLabel, scratchMachine, scratchRefusal, scratchUnsupportedText } from "../../apps/client/src/projects/scratch";

const runtime = { id: "claude", login: "logged_in", healthy: true } as unknown as NonNullable<Machine["runtimes"]>[number];
const machine = (id: string, extra: Partial<Machine> = {}): Machine => ({ id, name: id, online: true, lastSeen: "", ...extra });

describe("which machine offers 无项目", () => {
  test("only a machine that advertises scratchThreads: true does", () => {
    expect(advertisesScratch(machine("a"))).toBe(false);
    expect(advertisesScratch(machine("a", { scratchThreads: true }))).toBe(true);
    expect(advertisesScratch(null)).toBe(false);
    expect(scratchMachine([machine("a"), machine("b")], null)).toBeNull();
  });

  test("the machine filter decides: a filtered machine without the capability offers nothing, whatever the others do", () => {
    const machines = [machine("a"), machine("b", { scratchThreads: true })];
    expect(scratchMachine(machines, "a")).toBeNull();
    expect(scratchMachine(machines, "b")?.id).toBe("b");
    expect(scratchMachine(machines, "gone")).toBeNull();
    expect(scratchMachine(machines, null)?.id).toBe("b");
  });

  test("with no filter an online machine with a signed-in runtime wins, then any online one, then an offline one", () => {
    const off = machine("off", { online: false, scratchThreads: true, runtimes: [runtime] });
    const bare = machine("bare", { scratchThreads: true });
    const ready = machine("ready", { scratchThreads: true, runtimes: [runtime] });
    expect(scratchMachine([off, bare, ready], null)?.id).toBe("ready");
    expect(scratchMachine([off, bare], null)?.id).toBe("bare");
    expect(scratchMachine([off], null)?.id).toBe("off");
  });

  test("a machine already in view (the chosen project's) wins when it advertises, else the best advertiser", () => {
    const a = machine("a", { scratchThreads: true });
    const b = machine("b", { scratchThreads: true, runtimes: [runtime] });
    expect(scratchMachine([a, b], null)?.id).toBe("b");
    expect(scratchMachine([a, b], null, "a")?.id).toBe("a");
    expect(scratchMachine([a, machine("c"), b], null, "c")?.id).toBe("b");
    // The machine filter still decides over what is in view.
    expect(scratchMachine([a, b], "b", "a")?.id).toBe("b");
  });
});

describe("the label and the group", () => {
  test("the label is 临时目录, never a path or an id", () => {
    expect(SCRATCH_LABEL).toBe("临时目录");
  });

  test("only an explicit null project on a non-imported header is scratch", () => {
    expect(isScratchHeader({ project: null })).toBe(true);
    expect(scratchLabel({ project: null })).toBe("临时目录");
    expect(isScratchHeader({ project: null, importedFrom: { source: "t3" } })).toBe(false);
    expect(scratchLabel({ project: null, importedFrom: { source: "t3" } })).toBe("");
    expect(isScratchHeader({})).toBe(false);
    expect(isScratchHeader({ project: { id: "prj_a" } })).toBe(false);
    expect(isScratchHeader(undefined)).toBe(false);
  });

  test("the scratch group key cannot equal a project's or the no-project group's key, even for a project named 临时目录", () => {
    const key = scratchGroupKey("dev_mini");
    expect(key).not.toContain("@");
    for (const other of ["临时目录@dev_mini", "prj_a@dev_mini", "@dev_mini", "scratch@dev_mini"]) expect(key).not.toBe(other);
  });
});

describe("refusals", () => {
  const scratch = { projectId: null };
  test("unsupported_op always reads as unsupported", () => {
    expect(scratchRefusal(scratch, new ProtocolError("unsupported_op", "x"), true)).toBe(scratchUnsupportedText);
    expect(scratchRefusal(scratch, new ProtocolError("unsupported_op", "x"), false)).toBe(scratchUnsupportedText);
  });

  test("invalid reads as unsupported only for a machine that does not advertise scratch (§5.2.1 older writers), else neutral", () => {
    expect(scratchRefusal(scratch, new ProtocolError("invalid", "x"), false)).toBe(scratchUnsupportedText);
    expect(scratchRefusal(scratch, new ProtocolError("invalid", "x"), true)).toBe(scratchFailedText);
    expect(scratchFailedText).not.toBe(scratchUnsupportedText);
  });

  test("other failures, other errors and project threads keep the generic failure", () => {
    expect(scratchRefusal(scratch, new ProtocolError("rate_limited", "x"), true)).toBeNull();
    expect(scratchRefusal(scratch, new Error("boom"), true)).toBeNull();
    expect(scratchRefusal({ projectId: "prj_a" }, new ProtocolError("unsupported_op", "x"), false)).toBeNull();
  });
});
