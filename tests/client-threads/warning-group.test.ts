// Non-blocking warnings in the thread (#302, MBP acceptance of demo-v6): consecutive `notice` records with `level: warning`
// are ONE quiet collapsed row, a repeated text is one line with a count, and errors keep their own rows. The modules have no
// UI imports; apps/client is ignored by `bun test`, so this file lives here. Texts below are test fixtures, not real warnings.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../../apps/client/src/data/record-view";
import type { TimelineItem, WarningGroupItem } from "../../apps/client/src/data/types";
import { warningGrouper, warningSummary } from "../../apps/client/src/data/warning-group";

const notice = (item: string, data: RecordBody["data"]): RecordBody =>
  ({ item, kind: "notice", status: "completed", ts: 1, data });
const warn = (item: string, text: string, code = "configWarning") => notice(item, { level: "warning", code, text });
const rows = (records: RecordBody[]): TimelineItem[] => records.flatMap(record => timelineItem(record) ?? []);
const user = (id: string): TimelineItem => ({ kind: "user", id, md: "hi", attachments: [], steer: false });
const group = (item: TimelineItem | undefined) => {
  expect(item?.kind).toBe("warning_group");
  return item as WarningGroupItem;
};

test("a warning notice keeps its record code so a group can say what kind it is", () => {
  const [row] = rows([warn("n1", "config line one")]);
  expect(row).toMatchObject({ kind: "notice", tone: "warning", code: "configWarning" });
  // Info and error notices carry no code on the row.
  expect(rows([notice("n2", { level: "info", code: "server_restarted", text: "restarted" })])[0]).not.toHaveProperty("code");
});

test("consecutive warnings are one group at the first warning's place, with every record id as a member", () => {
  const out = warningGrouper()([user("u1"), ...rows([warn("n1", "first"), warn("n2", "second"), warn("n3", "third")]), user("u2")]);
  expect(out.map(item => item.kind)).toEqual(["user", "warning_group", "user"]);
  const g = group(out[1]);
  expect(g.id).toBe("warnings:n1");
  expect(g.members).toEqual(["n1", "n2", "n3"]);
  expect(g.lines.map(line => [line.text, line.count])).toEqual([["first", 1], ["second", 1], ["third", 1]]);
  expect(warningSummary(g)).toBe("3 条配置警告");
});

test("the same text repeated is one line with a count, and the count is not in the number of warnings", () => {
  const g = group(warningGrouper()(rows([warn("n1", "same"), warn("n2", "other"), warn("n3", "same")]))[0]);
  expect(g.lines).toEqual([{ id: "n1", text: "same", count: 2 }, { id: "n2", text: "other", count: 1 }]);
  expect(g.members).toEqual(["n1", "n2", "n3"]);
  expect(warningSummary(g)).toBe("2 条配置警告");
});

test("one distinct warning is its own text on the row; identical duplicates stay one line", () => {
  const g = group(warningGrouper()(rows([warn("n1", "dup"), warn("n2", "dup")]))[0]);
  expect(g.lines).toEqual([{ id: "n1", text: "dup", count: 2 }]);
  expect(warningSummary(g)).toBe("dup");
  expect(warningSummary(group(warningGrouper()(rows([warn("n1", "alone")]))[0]))).toBe("alone");
});

test("only a runtime's own codes fold; a warning the person may act on keeps its card and splits the run", () => {
  for (const code of ["configWarning", "deprecationNotice", "warning", "guardianWarning"]) {
    expect(warningGrouper()(rows([warn("n1", "x", code)]))[0]?.kind).toBe("warning_group");
  }
  for (const code of ["plan_changed", "plan_unavailable", "native_secret_unsupported", "codexThreadWriterConflict",
    "dsh_permission_unavailable", "runtime_handoff"]) {
    const [row] = warningGrouper()(rows([warn("n1", "needs a look", code)]));
    expect(row).toMatchObject({ kind: "notice", tone: "warning", code });
  }
  // A warning without any code is not known to be noise either.
  expect(warningGrouper()(rows([notice("n1", { level: "warning", text: "no code" })]))[0]?.kind).toBe("notice");
  const out = warningGrouper()(rows([warn("n1", "cfg a"), warn("n2", "cfg b"), warn("n3", "plan moved", "plan_changed"), warn("n4", "cfg c")]));
  expect(out.map(item => item.kind)).toEqual(["warning_group", "notice", "warning_group"]);
  expect(group(out[0]).members).toEqual(["n1", "n2"]);
  expect(out[1]).toMatchObject({ id: "n3", title: "计划已变化或无法读取" });
  expect(group(out[2]).members).toEqual(["n4"]);
});

test("the row says 配置警告 only when every line is a configuration warning", () => {
  expect(warningSummary(group(warningGrouper()(rows([warn("n1", "a"), warn("n2", "b")]))[0]))).toBe("2 条配置警告");
  const mixed = group(warningGrouper()(rows([warn("n1", "a"), warn("n2", "b", "deprecationNotice")]))[0]);
  expect(mixed.config).toBe(false);
  expect(warningSummary(mixed)).toBe("2 条警告");
  const deprecated = group(warningGrouper()(rows([warn("n1", "a", "deprecationNotice"), warn("n2", "b", "deprecationNotice")]))[0]);
  expect(warningSummary(deprecated)).toBe("2 条警告");
  expect(warningSummary(group(warningGrouper()(rows([warn("n1", "a", "warning"), warn("n2", "b", "guardianWarning")]))[0]))).toBe("2 条警告");
});

test("a row between two warnings keeps them apart: two groups, nothing moves", () => {
  const out = warningGrouper()([...rows([warn("n1", "a"), warn("n2", "b")]), user("u1"), ...rows([warn("n3", "a")])]);
  expect(out.map(item => item.kind)).toEqual(["warning_group", "user", "warning_group"]);
  expect(group(out[0]).members).toEqual(["n1", "n2"]);
  expect(group(out[2]).id).toBe("warnings:n3");
});

test("errors and other levels keep their own rows and prominence", () => {
  const records = [
    warn("n1", "quiet"),
    notice("n2", { level: "error", code: "hash_chain_break", text: "chain broke" }),
    { item: "e1", kind: "error", status: "completed", ts: 1, data: { class: "provider_error", message: "boom" } } as RecordBody,
    notice("n3", { level: "info", code: "server_restarted", text: "restarted" }),
    warn("n4", "quiet again"),
  ];
  const out = warningGrouper()(rows(records));
  expect(out.map(item => item.kind)).toEqual(["warning_group", "notice", "notice", "notice", "warning_group"]);
  expect(out.slice(1, 4).map(item => item.kind === "notice" && item.tone)).toEqual(["danger", "danger", "neutral"]);
});

test("`warn` is a warning too; a notice with no text is no row at all", () => {
  expect(group(warningGrouper()(rows([notice("n1", { level: "warn", code: "warning", text: "older writers say warn" })]))[0]).lines[0]?.text)
    .toBe("older writers say warn");
  expect(rows([warn("n1", "  ")])).toEqual([]);
});

test("a notice with a button of its own is not folded", () => {
  const withAction: TimelineItem = {
    kind: "notice", id: "q", tone: "warning", icon: "alert", title: "queued", body: "",
    action: { label: "取消排队", kind: "cancel_queue" },
  };
  expect(warningGrouper()([withAction]).map(item => item.kind)).toEqual(["notice"]);
});

test("the group row is reused while its lines are the same, and its id stays put as warnings join", () => {
  const fold = warningGrouper();
  const first = fold(rows([warn("n1", "a")]));
  expect(fold(rows([warn("n1", "a")]))[0]).toBe(first[0]!);
  const grown = fold(rows([warn("n1", "a"), warn("n2", "b")]));
  expect(grown[0]).not.toBe(first[0]!);
  expect(grown[0]!.id).toBe(first[0]!.id);
  const again = fold(rows([warn("n1", "a"), warn("n2", "b")]));
  expect(again[0]).toBe(grown[0]!);
});
