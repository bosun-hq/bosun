// The pure parts of the iPhone thread page: the composer's trailing button, picked files as attachments, the mode sheet's rows and
// the header's presence line and banner.
//   nsh test MobileThreadModels.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { modeView } from "./src/data/modePicker";
import { summarize } from "./src/data/record-view";
import type { PermissionCaps } from "./src/data/permissions";
import { denied, MAX_FILE_BYTES, MAX_IMAGE_BYTES, pendingFromPicked, placeholderOf, trailing } from "./src/ui/mobile/composerModel";
import { confirmCopy, modeRows, needsConfirmation } from "./src/ui/mobile/modeSheetModel";
import { presence, threadBanner } from "./src/ui/mobile/threadHeaderModel";
import { filterThreads, noFilter } from "./src/ui/mobile/threadListModel";

const caps = (cap: PermissionCaps["cap"]): PermissionCaps => ({
  modes: ["read_only", "approval_required", "auto_edit", "full_access"], scopes: ["once"], rules: false, cap,
});

test("the bar shows stop while running with an empty field, send with content, the dimmed send arrow otherwise", () => {
  expect(trailing({ working: true, hasContent: false, canSend: true })).toEqual({ kind: "stop" });
  expect(trailing({ working: true, hasContent: true, canSend: true })).toEqual({ kind: "send", disabled: false });
  expect(trailing({ working: false, hasContent: true, canSend: true })).toEqual({ kind: "send", disabled: false });
  expect(trailing({ working: false, hasContent: false, canSend: true })).toEqual({ kind: "send", disabled: true });
  // A failed upload holds the message back: send is dimmed, never hidden.
  expect(trailing({ working: false, hasContent: true, canSend: false })).toEqual({ kind: "send", disabled: true });
});

test("the placeholder is the board's during a run, the usage limit's own line wins", () => {
  expect(placeholderOf({ working: true, limit: null })).toBe("插话，或排队一条消息");
  expect(placeholderOf({ working: false, limit: null })).toBe("回复");
  expect(placeholderOf({ working: true, limit: "现在发送会排队，重置后按顺序发出" })).toBe("现在发送会排队，重置后按顺序发出");
});

test("picked files become uploading attachments; one too large or unreadable is listed as failed", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const file = (name: string, type: string) => new File([bytes], name, { type });
  const list = await pendingFromPicked([
    { name: "a.log", type: "text/plain", size: 3, file: file("a.log", "text/plain") },
    { name: "huge.zip", type: "application/zip", size: MAX_FILE_BYTES + 1, file: file("huge.zip", "application/zip") },
    { name: "big.png", type: "image/png", size: MAX_IMAGE_BYTES + 1, file: file("big.png", "image/png") },
    { name: "lost.txt", type: "text/plain", size: 3, file: null },
  ], 7);
  expect(list.map((a) => [a.id, a.kind, a.status])).toEqual([
    ["pa-7-0", "file", "uploading"], ["pa-7-1", "file", "failed"], ["pa-7-2", "image", "failed"], ["pa-7-3", "file", "failed"],
  ]);
  expect(list[1]!.error).toBe("文件太大（文件上限 50 MB）");
});

test("a denied picker is told from any other failure", () => {
  expect(denied({ code: "ERR_ACCESS_DENIED", permission: "picker" })).toBe(true);
  expect(denied(new Error("boom"))).toBe(false);
  expect(denied(null)).toBe(false);
});

test("the mode sheet lists what the machine allows, strictest first, and marks the current one", () => {
  const view = modeView("需审批", caps("full_access"))!;
  expect(modeRows(view).map((r) => [r.mode, r.current, r.widening])).toEqual([
    ["read_only", false, false], ["approval_required", true, false], ["auto_edit", false, true], ["full_access", false, true],
  ]);
});

test("a cap removes every mode above it from the sheet", () => {
  const view = modeView("需审批", caps("approval_required"))!;
  expect(modeRows(view).map((r) => r.mode)).toEqual(["read_only", "approval_required"]);
  // A thread reported above the cap is shown at the cap.
  expect(modeRows(modeView("完全放行", caps("approval_required"))!).find((r) => r.current)?.mode).toBe("approval_required");
});

test("only a wider mode asks first; 完全放行 keeps its once-per-thread confirmation", () => {
  const rows = modeRows(modeView("需审批", caps("full_access"))!);
  const by = (mode: string) => rows.find((r) => r.mode === mode)!;
  expect(needsConfirmation(by("read_only"), false)).toBe(false);
  expect(needsConfirmation(by("approval_required"), false)).toBe(false);
  expect(needsConfirmation(by("auto_edit"), false)).toBe(true);
  expect(needsConfirmation(by("full_access"), false)).toBe(true);
  expect(needsConfirmation(by("full_access"), true)).toBe(false);
  expect(needsConfirmation(by("auto_edit"), true)).toBe(true);
  expect(confirmCopy.full_access).toBe("智能体会直接运行命令、修改文件，不再逐条询问。");
});

test("a requested mode is the current one until the thread reports it, and widening is measured from it", () => {
  const view = modeView("需审批", caps("full_access"), "read_only")!;
  expect(view.shown).toBe("read_only");
  expect(modeRows(view).find((r) => r.mode === "approval_required")?.widening).toBe(true);
});

test("the presence line is machine and project; an unknown machine is 另一台机器, never its id, and counts as offline", () => {
  expect(presence({ name: "Mac mini", online: true }, "mac-mini", "pay-gateway")).toEqual({ text: "Mac mini · pay-gateway", machine: "Mac mini", project: "pay-gateway", workspace: "", online: true });
  expect(presence(null, "ghost", "")).toEqual({ text: "另一台机器", machine: "另一台机器", project: "", workspace: "", online: false });
});

test("the banner says what is not as the dot suggests, and nothing while all is well", () => {
  const mac = { name: "Mac mini", online: true, presenceUnknown: false };
  const away = { name: "MacBook Pro", online: false, presenceUnknown: false };
  expect(threadBanner({ connection: "connected", machine: mac, readOnly: false })).toBeNull();
  expect(threadBanner({ connection: "connected", machine: away, readOnly: false })?.text).toBe("MacBook Pro 离线 · 消息会在它上线后送达");
  // A read-only thread sends nothing, and a machine whose presence is unknown is not called offline.
  expect(threadBanner({ connection: "connected", machine: away, readOnly: true })).toBeNull();
  expect(threadBanner({ connection: "connected", machine: { ...away, presenceUnknown: true }, readOnly: false })).toBeNull();
  expect(threadBanner({ connection: "reconnecting", machine: mac, readOnly: false })?.kind).toBe("connecting");
  expect(threadBanner({ connection: "offline", machine: mac, readOnly: false })?.kind).toBe("relay-offline");
  expect(threadBanner({ connection: "needs_recovery", machine: mac, readOnly: false })).toEqual({ kind: "recovery", text: "历史验证失败，同步已暂停" });
});

// A subtask's thread is its parent's row; it is listed on its own only when the list cannot show the parent (data/thread-tree).
const headerOf = (thread: string, parent?: { thread: string; task: string; attempt: string }): RecordBody => ({
  item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
  data: { title: `${thread.slice(4)} work`, runtime: "claude", project: { id: "prj_pay", name: "pay" }, ...(parent && { parent }) },
});
const taskOf = (child: string): RecordBody => ({
  item: "tsk_a", kind: "task", run: "run_1", ts: 10, status: "pending",
  data: { task: "tsk_a", attempt: "tsk_a.a1", target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, title: "Task", state: "running", childThread: child },
});
const parentThread = () => summarize("thr_parent", "dev_mac", [headerOf("thr_parent"), taskOf("thr_child")]);
const childThread = () => summarize("thr_child", "dev_vm", [headerOf("thr_child", { thread: "thr_parent", task: "tsk_a", attempt: "tsk_a.a1" })]);

test("the iPhone list shows a verified child through its parent, and on its own when the list has no parent to show it", () => {
  const ids = (filter = noFilter, threads = [parentThread(), childThread()]) => filterThreads(threads, filter, (id) => id).map((t) => t.id);
  expect(ids()).toEqual(["thr_parent"]);
  // The parent is archived, filtered out by the machine filter or the search, or not loaded: the child has no row to ride on.
  expect(ids(noFilter, [{ ...parentThread(), archived: true }, childThread()])).toEqual(["thr_child"]);
  expect(ids({ ...noFilter, machineId: "dev_vm" })).toEqual(["thr_child"]);
  expect(ids({ ...noFilter, query: "child work" })).toEqual(["thr_child"]);
  expect(ids(noFilter, [childThread()])).toEqual(["thr_child"]);
  // A child whose parent's task does not point at it is not hidden by a header that merely names the parent.
  const stranger = summarize("thr_child", "dev_vm", [headerOf("thr_child", { thread: "thr_parent", task: "tsk_other", attempt: "tsk_other.a1" })]);
  expect(ids(noFilter, [parentThread(), stranger])).toEqual(["thr_parent", "thr_child"]);
});

test("the iPhone list never lists a Codex worker's thread, which has a header parent and no task", () => {
  const worker = { ...summarize("thr_worker", "dev_mac", [headerOf("thr_worker", { thread: "thr_parent", task: "", attempt: "" })]),
    relationshipHeader: { parent: { thread: "thr_parent" }, imported: false, previous: [], codexChild: "worker-a" } };
  expect(filterThreads([parentThread(), worker], noFilter, (id) => id).map((t) => t.id)).toEqual(["thr_parent"]);
  expect(filterThreads([worker], noFilter, (id) => id)).toEqual([]);
});
