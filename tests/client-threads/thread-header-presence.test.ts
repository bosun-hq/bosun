// The iPhone thread header's presence line: machine and project are two parts of one line, so the header can cut the project first.
// The layout (nothing wider than the title block) is measured by apps/client/MobileOverflow.test.tsx.
import { expect, test } from "bun:test";
import { presence, workspaceSuffix } from "../../apps/client/src/ui/mobile/threadHeaderModel";

test("the line is the machine and the project, each kept apart for the header", () => {
  expect(presence({ name: "MacBook Pro (Staging QA)", online: true }, "mbp", "bosun-v11-folder-picker.b2ELil")).toEqual({
    text: "MacBook Pro (Staging QA) · bosun-v11-folder-picker.b2ELil", machine: "MacBook Pro (Staging QA)", project: "bosun-v11-folder-picker.b2ELil", workspace: "", online: true,
  });
});

test("no project leaves the machine alone; an unknown machine is 另一台机器, never its id, and is offline", () => {
  expect(presence({ name: "Mac mini", online: false }, "mac-mini", "")).toEqual({ text: "Mac mini", machine: "Mac mini", project: "", workspace: "", online: false });
  expect(presence(null, "ghost", "pay-gateway")).toEqual({ text: "另一台机器 · pay-gateway", machine: "另一台机器", project: "pay-gateway", workspace: "", online: false });
});

test("the workspace suffix: the branch, plus +N when other synced threads share the directory", () => {
  expect(workspaceSuffix(null)).toBe("");
  expect(workspaceSuffix({ branch: "", sharers: 2 })).toBe("");
  expect(workspaceSuffix({ branch: "bosun/thr_1", sharers: 0 })).toBe("⎇ bosun/thr_1");
  expect(presence({ name: "Mac mini", online: true }, "m", "pay-gateway", { branch: "main", sharers: 2 })).toEqual({
    text: "Mac mini · pay-gateway · ⎇ main · +2 本机已同步", machine: "Mac mini", project: "pay-gateway", workspace: "⎇ main · +2 本机已同步", online: true,
  });
});
