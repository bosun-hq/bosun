// The iPhone thread header's presence line: machine and project are two parts of one line, so the header can cut the project first.
// The layout (nothing wider than the title block) is measured by apps/client/MobileOverflow.test.tsx.
import { expect, test } from "bun:test";
import { presence } from "../../apps/client/src/ui/mobile/threadHeaderModel";

test("the line is the machine and the project, each kept apart for the header", () => {
  expect(presence({ name: "MacBook Pro (Staging QA)", online: true }, "mbp", "bosun-v11-folder-picker.b2ELil")).toEqual({
    text: "MacBook Pro (Staging QA) · bosun-v11-folder-picker.b2ELil", machine: "MacBook Pro (Staging QA)", project: "bosun-v11-folder-picker.b2ELil", online: true,
  });
});

test("no project leaves the machine alone; an unknown machine is 另一台机器, never its id, and is offline", () => {
  expect(presence({ name: "Mac mini", online: false }, "mac-mini", "")).toEqual({ text: "Mac mini", machine: "Mac mini", project: "", online: false });
  expect(presence(null, "ghost", "pay-gateway")).toEqual({ text: "另一台机器 · pay-gateway", machine: "另一台机器", project: "pay-gateway", online: false });
});
