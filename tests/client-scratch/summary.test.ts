// How a project-less thread reads in the thread list (#297, §5.2.1), through the two real summarizers: the live one
// (record-view `summarize`, used for every thread opened or loaded this session) and the cached one. A native header with
// `project: null` is 临时目录, flagged scratch, with no path and no project id; imported history with a null project and a
// header that merely omits `project` are not.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarizeCachedThread } from "../../apps/client/src/data/cached";
import { summarize } from "../../apps/client/src/data/record-view";

const thread = (data: Record<string, unknown>): RecordBody => ({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data });
const live = (data: Record<string, unknown>) => summarize("thr_x", "dev_mini", [thread(data)]);
const cached = (data: Record<string, unknown>, projectId: string | null = null) =>
  summarizeCachedThread({ id: "thr_x", machineId: "dev_mini", projectId, header: thread(data), archived: false });

for (const [name, summary] of [["live", live], ["cached", cached]] as const) {
  test(`${name}: a native thread whose header names no project is 临时目录, flagged, with no path and no project id`, () => {
    const { location } = summary({ runtime: "claude", project: null });
    expect(location.project).toBe("临时目录");
    expect(location.scratch).toBe(true);
    expect(location.path).toBe("");
    expect(location.projectId).toBeUndefined();
  });

  test(`${name}: a thread with a registered project keeps the project's name and is not scratch`, () => {
    const { location } = summary({ runtime: "claude", project: { id: "prj_pay", name: "pay-gateway", title: "pay-gateway", path: "/work/pay-gateway" } });
    expect(location.project).toBe("pay-gateway");
    expect(location.scratch).toBeUndefined();
  });

  test(`${name}: a header that says nothing about a project is not mistaken for scratch`, () => {
    const { location } = summary({ runtime: "claude" });
    expect(location.project).not.toBe("临时目录");
    expect(location.scratch).toBeUndefined();
  });
}

test("live: imported history with a null project keeps the no-project name, never 临时目录", () => {
  const imported = { runtime: "claude", project: null,
    importedFrom: { source: "t3", threadId: "old", projectId: "old-project", createdAt: 1, updatedAt: 2 } };
  const { location } = live(imported);
  expect(location.project).not.toBe("临时目录");
  expect(location.scratch).toBeUndefined();
});

test("live: no scratch directory path or basename reaches the summary", () => {
  const summary = live({ runtime: "claude", project: null, cwd: "/Users/x/.bosun/scratch/scr_ABC", path: "/Users/x/.bosun/scratch/scr_ABC" });
  expect(JSON.stringify(summary.location)).not.toContain("scr_");
});
