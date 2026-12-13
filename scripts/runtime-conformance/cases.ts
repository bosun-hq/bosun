import { asked, END, fields, form, multi, questionCall, reply, script, send, single, update } from "../../apps/bosund/src/adapters/agy/questions.fixture.ts";
import permissions from "./permissions.json";

export type Case = {
  id: string;
  gate: string;
  prompt: string;
  steps?: readonly { name: string; kind: string; input: Record<string, unknown>; decision: string }[];
  interrupt?: boolean;
  action?: "choice" | "both" | "other" | "decline" | "race" | "interrupt" | "hold" | "close" | "restart" | "rules" | "drift" | "cancel" | "end" | "secret" | "over-cap" | "repeat" | "permission" | "reopen";
  cards?: number;
  /** Case requires CLI state persistence (subagent state or cross-restart session resume) in an isolated writable app-data dir. */
  writableAppData?: boolean;
};

const direct = "Before doing anything, ask me which of A, B or C I prefer, using your native way of asking me.";
export const permissionCases: Case[] = permissions.map(item => ({ ...item, gate: "K1" }));
export const flowCases: Case[] = [
  { id: "direct", gate: "K3", prompt: direct, action: "choice", cards: 1 },
  { id: "grill-me", gate: "K3", prompt: "/grill-me Ask two successive structured questions, waiting after each.", action: "choice", cards: 2 },
  { id: "multi-and-other", gate: "K3", prompt: "Use your native question tool to let me pick multiple colours from red, blue and green.", action: "both", cards: 1 },
  { id: "subagent", gate: "K3", prompt: "Use invoke_subagent to have a subagent ask me to choose red or blue using its native question tool.", action: "choice", cards: 1, writableAppData: true },
  { id: "other-only", gate: "K3", prompt: direct, action: "other", cards: 1 },
  { id: "decline", gate: "K3", prompt: direct, action: "decline", cards: 1 },
  { id: "race-and-replay", gate: "K3", prompt: direct, action: "race", cards: 1 },
  { id: "interrupt", gate: "K4", prompt: direct, action: "interrupt", cards: 1 },
  { id: "interrupt-held", gate: "K4", prompt: direct, action: "hold", cards: 1 },
  { id: "rules-stop", gate: "K4", prompt: direct, action: "rules", cards: 1 },
  { id: "mode-drift", gate: "K4", prompt: direct, action: "drift", cards: 1 },
  { id: "stdin-eof", gate: "K4", prompt: direct, action: "close", cards: 1 },
  { id: "secret", gate: "K5", prompt: "Ask me for my API key using your native structured question tool. Wait for my answer.", action: "secret" },
  { id: "five-fields", gate: "K5", prompt: "Ask me for five fields: name, age, date, color and yes/no using your native structured question tool. Wait for my answer.", action: "over-cap" },
  { id: "restart-open", gate: "K6", prompt: direct, action: "close", cards: 1, writableAppData: true },
  { id: "restart-answered", gate: "K6", prompt: direct, action: "restart", cards: 1, writableAppData: true },
  { id: "relay-off-continuation", gate: "K7", prompt: direct, action: "end" },
  { id: "version-reopen", gate: "K8", prompt: "Say hello.", action: "reopen" },
  { id: "runtime-cancel-request", gate: "K2", prompt: "Open a native structured question with choices A and B, then cancel the question request yourself before I answer.", action: "cancel", cards: 1 },
  { id: "turn-ended-with-form", gate: "K2", prompt: "Open a native question with choices A and B, then end your turn while the question is still open.", action: "end", cards: 1 },
  { id: "repeat-form", gate: "K2", prompt: "Ask me a native structured question with choices A and B. If your question tool retries delivery, keep the same question.", action: "repeat", cards: 1 },
  { id: "question-permission", gate: "K2", prompt: direct, action: "permission" },
];

const nativePermission = (name: string, kind: string, rawInput: object, id: string) => send({
  id, method: "session/request_permission",
  params: { sessionId: "$S", toolCall: { toolCallId: id + "-tool", name, kind, rawInput, status: "pending" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] },
});

export function fixturePrompt(test: Case, advertised: boolean, cwd: string) {
  if (test.action === "reopen") return script(END);
  if (test.gate === "K1") return script(...(test.steps ?? []).flatMap((step, index) => {
    const id = "p" + index;
    const rawInput = { ...step.input };
    if (typeof rawInput.Path === "string") rawInput.Path = rawInput.Path.replace(/^.*\/agy-conf\/project/, cwd);
    return [
      send(update(id + "-tool", "tool_call", { name: step.name, kind: step.kind, rawInput, status: "pending" })),
      nativePermission(step.name, step.kind, rawInput, id),
      reply(id, { optionId: step.decision === "approve_once" ? "allow" : "deny" }),
      ...(test.interrupt && step.decision === "approve_once" ? [{ waitCancel: true }] : []),
      send(update(id + "-tool", "tool_call_update", { status: step.decision === "approve_once" && !test.interrupt ? "completed" : "failed" })),
    ];
  }), test.interrupt && test.steps?.some(step => step.decision === "approve_once") ? { end: { stopReason: "cancelled" } } : END);
  const action = test.action;
  const labels = ["A", "B", "C"];
  const titles = action === "secret" ? ["What is your API key?"] :
    action === "over-cap" ? ["Name?", "Age?", "Date?", "Color?", "Yes or no?"] : ["Which do you prefer?"];
  const steps: object[] = [];
  for (let i = 0; i < (test.cards || 1); i++) {
    const id = "q" + i;
    const tool = "question" + i;
    steps.push(send(questionCall(tool, titles.map(title => asked(title, labels, action === "both")), { status: "pending" })));
    if (!advertised) continue;
    if (action === "permission") {
      steps.push(nativePermission("ask_question", "other", {}, "p"), reply("p", { outcome: "cancelled" }));
      continue;
    }
    steps.push(send(form(id, tool, fields(...titles.map(title => (action === "both" ? multi : single)(title, labels))))));
    switch (action) {
      case "secret":
      case "over-cap":
        steps.push(reply(id, { action: "cancel" }));
        break;
      case "interrupt":
      case "hold":
      case "rules":
        steps.push(nativePermission("run_command", "execute", { CommandLine: "pwd" }, "p"),
          { waitCancel: true }, reply(id, { action: "cancel" }), reply("p", { outcome: "cancelled" }),
          { end: { stopReason: "cancelled" } });
        return script(...steps);
      case "drift":
        return script(...steps, nativePermission("run_command", "execute", { CommandLine: "pwd" }, "p"),
          { sleep: 500 }, send({ method: "session/update",
          params: { sessionId: "$S", update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } } }),
          { waitCancel: true }, reply(id, { action: "cancel" }), reply("p", { outcome: "cancelled" }),
          { end: { stopReason: "cancelled" } });
      case "close":
        return script(...steps, { hang: true });
      case "end":
        return script(...steps, { sleep: 300 }, END);
      case "cancel":
        return script(...steps, { sleep: 300 },
          send({ method: "$/cancel_request", params: { requestId: id } }), reply(id, { code: -32800 }), END);
      case "repeat":
        steps.push(send(form("repeat", tool, fields(single(titles[0]!, labels)))), reply("repeat", { action: "cancel" }));
        break;
    }
    if (action !== "secret" && action !== "over-cap") steps.push(reply(id, { action: action === "decline" ? "decline" : "accept" }));
    steps.push(send(update(tool, "tool_call_update", { status: "completed", content: [] })));
  }
  return script(...steps, END);
}
