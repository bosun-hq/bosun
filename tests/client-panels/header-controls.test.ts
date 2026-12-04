// The right panel's header controls (Desktop-Panels figure 3, Desktop-Split) and the launcher's entries: which control shows
// for which tab, and that an entry without data is never listed.
import { expect, test } from "bun:test";
import { headerControls, launcherEntries, LAUNCHER } from "../../apps/client/src/data/rightPanel";

const base = { promotable: true, docked: true, expanded: false };

test("the launcher and files, PR and terminal tabs show + ⤢ ×; a thread tab shows + ↗ ×", () => {
  expect(headerControls({ ...base, activeKind: null })).toEqual({ add: true, promote: false, expand: true, hide: true });
  for (const kind of ["files", "pr", "issue", "terminal", "preview", "subagent"]) {
    expect(headerControls({ ...base, activeKind: kind })).toEqual({ add: true, promote: false, expand: true, hide: true });
  }
  expect(headerControls({ ...base, activeKind: "thread" })).toEqual({ add: true, promote: true, expand: false, hide: true });
});

test("an expanded panel keeps ⤢ on a thread tab so it can go back", () => {
  expect(headerControls({ ...base, activeKind: "thread", expanded: true })).toEqual({ add: true, promote: true, expand: true, hide: true });
});

test("a read-only sub-session cannot be promoted, and the drawer and the phone page do not expand", () => {
  expect(headerControls({ ...base, activeKind: "thread", promotable: false }).promote).toBe(false);
  expect(headerControls({ ...base, activeKind: null, docked: false }).expand).toBe(false);
  expect(headerControls({ ...base, activeKind: "files", docked: false, expanded: true }).expand).toBe(false);
});

test("the launcher's keys are the board's letters and only listed entries keep one", () => {
  expect(LAUNCHER.map((entry) => `${entry.label} ${entry.key.toUpperCase()}`)).toEqual([
    "浏览器 B", "终端 T", "文件 F", "差异 D", "PR P", "已关联项 L", "设备 M", "侧聊 S",
  ]);
  // The PR entries come together; 已关联项, 设备 and 侧聊 are never listed until a flag says their data exists.
  const withPr = launcherEntries({ files: true, diff: true, pr: true });
  expect(withPr.map((entry) => entry.key)).toEqual(["f", "d", "p"]);
  expect(launcherEntries({ files: true, pr: true }).map((entry) => entry.id)).toEqual(["files", "pr"]);
});
