// A thread whose header names a runtime this client does not know reads as that id, through both summarizers, with no
// model or effort settings to change; a header without a runtime still reads as Claude Code.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarizeCachedThread } from "../../apps/client/src/data/cached";
import { summarize, taskItem } from "../../apps/client/src/data/record-view";
import { isKnownRuntime, runtimeLabel } from "../../apps/client/src/data/runtime-identity";
import { runtimeCatalogs } from "../../apps/client/src/models";

const thread = (data: Record<string, unknown>): RecordBody => ({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data });
const live = (data: Record<string, unknown>) => summarize("thr_x", "dev_mini", [thread(data)]);
const cached = (data: Record<string, unknown>) =>
  summarizeCachedThread({ id: "thr_x", machineId: "dev_mini", projectId: null, header: thread(data), archived: false });

describe("runtimeLabel", () => {
  test("known ids, a missing id, and an unknown id", () => {
    expect(runtimeLabel("claude")).toBe("Claude Code");
    expect(runtimeLabel("codex")).toBe("Codex");
    expect(runtimeLabel("dsh")).toBe("DSH");
    expect(runtimeLabel("agy")).toBe("Antigravity");
    expect(runtimeLabel(undefined)).toBe("Claude Code");
    expect(runtimeLabel("")).toBe("Claude Code");
    expect(runtimeLabel("nova")).toBe("nova" as never);
    expect(runtimeLabel("Codex")).toBe("Codex" as never);
    expect(runtimeLabel("Codex", true)).toBe("Codex");
    expect(runtimeLabel("bad id with spaces")).toBe("Claude Code");
    expect(isKnownRuntime("DSH")).toBe(true);
    expect(isKnownRuntime("Antigravity")).toBe(true);
    expect(isKnownRuntime("nova")).toBe(false);
  });
});

for (const [name, summary] of [["live", live], ["cached", cached]] as const) {
  test(`${name}: an unknown runtime shows its id and offers no model or effort settings`, () => {
    const unknown = summary({ runtime: "nova", runtimeEpoch: 0, model: "synthetic", effort: "high", mode: "approval_required" });
    expect(unknown.location.runtime).toBe("nova" as never);
    expect(unknown.writerSettings).toBeUndefined();
    const known = summary({ runtime: "codex", model: "gpt", effort: "high" });
    expect(known.location.runtime).toBe("Codex");
    expect(known.writerSettings?.current).toMatchObject({ runtime: "Codex", model: "gpt" });
    expect(summary({}).location.runtime).toBe("Claude Code");
    // Antigravity is known: its label, and the profile its header records.
    const agy = summary({ runtime: "agy", runtimeEpoch: 0, model: "synthetic", mode: "approval_required",
      profile: { id: "agy_native_default", runtimeEpoch: 0 } });
    expect(agy.location.runtime).toBe("Antigravity");
    expect(agy.executionProfile).toEqual({ kind: "valid", profile: "agy_native_default" });
  });
}

test("a task naming an unknown runtime keeps the id", () => {
  const item = taskItem({ item: "tsk_1", kind: "task", status: "running", ts: 1,
    data: { title: "t", target: { machine: "dev_mini", runtime: "nova", project: "prj_x" }, state: "running" } });
  expect(item.target).toBe("dev_mini · nova · prj_x");
});

test("no model catalog exists for an unknown runtime", () => {
  const catalogs = runtimeCatalogs({ id: "dev_mini", runtimes: [] } as never, ["nova" as never]);
  expect(catalogs.map(catalog => catalog.models.length)).toEqual([0]);
  expect(catalogs[0]!.disabled).toBe(false);
});
