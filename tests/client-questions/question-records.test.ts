// How the client reads the question records of §10.5 (Questions): a card that may be declined, a declined one, a follow-up, the
// tool call written without its input, the two notices and the consent line. Pure TypeScript, no nsh.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { readRuntimeSummaries } from "@bosun/identity";
import { adoptionConfirmation, agyStatement, consentSheet, machineRelaysQuestions } from "../../apps/client/src/data/native-profiles";
import { presentNotice } from "../../apps/client/src/data/notice-codes";
import { ANTIGRAVITY } from "../../apps/client/src/data/runtime-registry";
import { timelineItem } from "../../apps/client/src/data/record-view";
import type { QuestionItem } from "../../apps/client/src/data/types";

const questions = [{ id: "q1", header: "", prompt: "Which environment?", multiSelect: false, allowOther: true,
  options: [{ label: "staging" }, { label: "prod" }] }];
const question = (status: string, data: Record<string, unknown> = {}) => timelineItem({
  item: "itm_q", kind: "question", status, ts: 1, data: { request: "qst_1", questions, answer: null, ...data },
} as unknown as RecordBody) as QuestionItem;

test("only a waiting card that says so may be declined", () => {
  expect(question("waiting", { declinable: true })).toMatchObject({ state: "waiting", declinable: true });
  // The shape every other writer and every older record has.
  expect(question("waiting")).not.toHaveProperty("declinable");
  expect(question("waiting", { declinable: "true" })).not.toHaveProperty("declinable");
  expect(question("completed", { declinable: true })).not.toHaveProperty("declinable");
});

test("a declined card is its own state, not a skipped one", () => {
  const item = question("declined", { declinable: true, resolution: { by: "dev_1", at: 1 } });
  expect(item).toMatchObject({ state: "declined", note: "你选择了不回答" });
  expect(item.answer).toBeUndefined();
  expect(question("cancelled", { reason: "skipped" }).state).toBe("skipped");
});

test("a follow-up says that typing sends a new message", () => {
  const item = question("completed", { delivery: "follow_up", runtimeGen: "gen_1" });
  expect(item).toMatchObject({ state: "unanswered", note: "这不是答题卡：在输入框发送的内容会作为一条新消息发给智能体。" });
});

test("a question tool call written without its input is an ordinary tool row", () => {
  const row = timelineItem({
    item: "itm_t", kind: "tool_call", status: "cancelled", ts: 1, run: "run_1",
    data: { server: "agy", name: "ask_question", input: { withheld: "question not shown" }, output: null },
  } as unknown as RecordBody);
  expect(row).toMatchObject({ kind: "worklog", id: "itm_t" });
});

test("the two question notices are cards with fixed copy", () => {
  expect(presentNotice({ code: "agy_question_unavailable", level: "warning", text: "SECRET" })).toMatchObject({
    form: "card", tone: "warning", title: "Antigravity 的提问无法在 Bosun 中显示", body: "已取消这次提问，没有替你回答任何内容。",
  });
  const secret = presentNotice({ code: "agy_secret_unsupported", level: "warning", text: "SECRET" });
  expect(secret).toMatchObject({ form: "card", title: "Antigravity 的提问可能涉及密钥，未转发" });
  expect(secret.body).toContain("可能误判");
  expect(secret.body).not.toContain("SECRET");
});

test("the consent statement says how questions arrive only for a machine that relays them", () => {
  const line = "Antigravity 的提问会以提问卡发给你；看起来涉及密码或密钥的提问不会转发。";
  const sheet = (relays?: boolean) => consentSheet(ANTIGRAVITY.profile.id, "mac-mini", { kind: "scratch" }, relays).lines;
  const adoption = (relaysQuestions?: boolean) => adoptionConfirmation({
    thread: "t", machine: "mac-mini", runtime: "Antigravity", recorded: false, queued: 0,
    ...(relaysQuestions !== undefined && { relaysQuestions }),
  }).statement;
  // No writer publishes that it relays, so this is what every consent says today.
  for (const lines of [agyStatement("mac-mini"), sheet(), sheet(false), adoption()]) expect(lines).not.toContain(line);
  for (const lines of [agyStatement("mac-mini", true), sheet(true), adoption(true)]) {
    expect(lines.slice(-2)).toEqual([line, "Antigravity 是实验性的。"]);
    expect(lines.filter(other => other !== line)).toEqual(agyStatement("mac-mini"));
  }
});

test("a machine relays only when its verified inventory row says so, and only for that runtime", () => {
  const machine = (row: object) => ({ runtimes: readRuntimeSummaries([{ version: "1.5.25", login: "logged_in", ...row }]) });
  expect(machineRelaysQuestions(machine({ id: "agy", relaysQuestions: true }), ANTIGRAVITY.profile.id)).toBe(true);
  expect(machineRelaysQuestions(machine({ id: "agy" }), ANTIGRAVITY.profile.id)).toBe(false);
  expect(machineRelaysQuestions(machine({ id: "agy", relaysQuestions: "true" }), ANTIGRAVITY.profile.id)).toBe(false);
  expect(machineRelaysQuestions(machine({ id: "dsh", relaysQuestions: true }), ANTIGRAVITY.profile.id)).toBe(false);
  expect(machineRelaysQuestions({ runtimes: null }, ANTIGRAVITY.profile.id)).toBe(false);
  expect(machineRelaysQuestions(undefined, ANTIGRAVITY.profile.id)).toBe(false);
});
