import { expect, test } from "bun:test";
import { defaultWorkspace, readRememberedWorkspaces, rememberWorkspace, workspaceOptions } from "./new-thread-workspace.ts";

const able = { supportsWorktree: true, supportsWorkspaceList: true, supportsScratch: true };

test("offers what the machine can do", () => {
  expect(workspaceOptions(able).map(option => option.label)).toEqual(["新工作树", "主目录", "已有工作树", "临时对话"]);
  expect(workspaceOptions({}).map(option => [option.id, option.disabled])).toEqual([["worktree", "这台机器不支持工作树"], ["main", undefined]]);
});

test("starts where the last thread of the project did, else away from uncommitted changes", () => {
  expect(defaultWorkspace({ dirty: true }, able, undefined)).toEqual({ choice: "worktree", dirty: true });
  expect(defaultWorkspace({ dirty: false }, able, undefined)).toEqual({ choice: "main", dirty: false });
  expect(defaultWorkspace({ dirty: true }, {}, "worktree")).toEqual({ choice: "main", dirty: false });
  expect(defaultWorkspace({ dirty: true }, able, "scratch")).toEqual({ choice: "scratch", dirty: false });
});

test("forgets the oldest choice and what it cannot read", () => {
  let saved = readRememberedWorkspaces({ a: "main", b: "attach", c: 1 });
  expect(saved).toEqual({ a: "main" });
  for (let i = 0; i < 200; i++) saved = rememberWorkspace(saved, `m/${i}`, "worktree");
  expect(Object.keys(saved)).toHaveLength(200);
  expect(saved.a).toBeUndefined();
});
