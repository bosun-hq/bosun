// A message's runtime label is the one its own run had, never the thread's current setting (#302, found in v13 acceptance: after 换 agent from
// Claude Code to Codex the earlier Claude reply's line read "· Codex"). Through the production shells on the fake source (testing/RunLabelsApp.tsx),
// which accepts a switch as the live source's verified header does. The wire half (signed records, the cache, the newest epoch) is
// tests/integration/client-record-projection.test.ts; the pure half is tests/client-threads/run-labels.test.ts.
// Headless: `nsh test RunLabels.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const desktop = { platform: "macos", width: 1312, height: 800 } as const;
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const text = (app: App) => app.texts().join("\n");
/** What the store says each reply and subagent card ran with, in timeline order: [id, runtime, model, effort]. */
const labels = (app: App) => text(app).split("\n").filter((line) => /^(a|sa)\d+\|/.test(line)).map((line) => line.split("|") as [string, string, string, string]);
const runtimes = (app: App) => labels(app).map(([id, runtime]) => [id, runtime]);
const ONE = [["sa0", "Claude Code"], ["a0", "Claude Code"]];

const startDesktop = async (params: Record<string, string> = {}): Promise<App> => {
  // Advance the fixture stream only on test clock steps. Both the in-flight
  // and completed assertions must observe their respective turn, even on a busy host.
  const app = await open("./testing/RunLabelsApp.tsx", { ...desktop, host: { params }, clock: {} });
  await app.waitFor("id:thread:t-sign");
  await app.press("id:thread:t-sign");
  await app.waitFor("id:composer");
  await app.waitFor("id:assistant-meta:a0");
  return app;
};
/** 换 agent through the desktop picker, as ComposerRuntimeSwitch.test.tsx drives it. */
const switchTo = async (app: App, runtime: "Codex" | "Claude Code", model: string) => {
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  await app.press(`id:model-runtime:${runtime}`);
  await app.press(`id:model-option:${model}`);
  await app.waitFor("id:model-switch-confirm");
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
};
const ask = async (app: App, words: string) => {
  await app.type("id:composer", words);
  await app.press("id:send");
};
/** The reply of the turn just asked, once it has finished. */
const finished = async (app: App) => {
  await app.waitFor("id:interrupt");
  await app.waitFor("id:interrupt", { state: "gone" });
};
/** The lines under replies on screen ("Mac mini · Claude Code"); the thread shows one, under its last reply. */
const metas = (app: App) => app.texts().filter((line) => /^Mac mini · (Claude Code|Codex)$/.test(line));

test("the desktop's line under a reply keeps its own run's runtime through 换 agent to Codex, a Codex turn, back to Claude and a Claude turn", async () => {
  const app = await startDesktop({ tokens: "25" });
  expect(runtimes(app)).toEqual(ONE);
  expect(labels(app).map(([, , model, effort]) => [model, effort])).toEqual([["Opus", ""], ["Opus", ""]]);
  expect(app.shows("id:assistant-meta:a0")).toBe(true);
  expect(metas(app)).toEqual(["Mac mini · Claude Code"]);

  // Claude → Codex: the thread now says Codex, the reply written by Claude does not.
  await switchTo(app, "Codex", "GPT-5");
  expect(text(app)).toContain("switch:codex");
  expect(runtimes(app)).toEqual(ONE);
  expect(app.shows("id:assistant-meta:a0")).toBe(true);
  expect(metas(app)).toEqual(["Mac mini · Claude Code"]);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);

  // The Codex turn, while it streams and when it is written: the new reply is Codex's, the old one is still Claude's.
  await ask(app, "再来一轮");
  await app.waitFor("id:interrupt");
  expect(runtimes(app).slice(0, 2)).toEqual(ONE);
  expect(runtimes(app).at(-1)?.[1]).toBe("Codex");
  expect(metas(app).includes("Mac mini · Codex")).toBe(false);
  await finished(app);
  const afterCodex = labels(app);
  const codexReply = afterCodex.at(-1)!;
  expect(afterCodex.map(([id, runtime, model]) => [id, runtime, model])).toEqual([["sa0", "Claude Code", "Opus"], ["a0", "Claude Code", "Opus"], [codexReply[0], "Codex", "GPT-5"]]);
  expect(codexReply[3]).toBe("medium");
  expect(app.shows(`id:assistant-meta:${codexReply[0]}`)).toBe(true);
  expect(metas(app)).toEqual(["Mac mini · Codex"]);
  expect(app.shows("id:assistant-meta:a0")).toBe(false);

  // Codex → Claude: the thread's header is the newest epoch, and nothing written before it changes.
  await switchTo(app, "Claude Code", "Opus");
  expect(runtimes(app)).toEqual([["sa0", "Claude Code"], ["a0", "Claude Code"], [codexReply[0], "Codex"]]);
  expect(metas(app)).toEqual(["Mac mini · Codex"]);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);

  await ask(app, "最后一轮");
  await app.waitFor("id:interrupt");
  expect(runtimes(app).at(-1)?.[1]).toBe("Claude Code");
  expect(runtimes(app).slice(0, 3)).toEqual([["sa0", "Claude Code"], ["a0", "Claude Code"], [codexReply[0], "Codex"]]);
  await finished(app);
  const last = labels(app).at(-1)!;
  expect(labels(app).map(([id, runtime]) => [id, runtime])).toEqual([["sa0", "Claude Code"], ["a0", "Claude Code"], [codexReply[0], "Codex"], [last[0], "Claude Code"]]);
  expect(metas(app)).toEqual(["Mac mini · Claude Code"]);
  expect(app.shows(`id:assistant-meta:${last[0]}`)).toBe(true);
  expect(app.shows(`id:assistant-meta:${codexReply[0]}`)).toBe(false);
  expect(text(app).split("\n").filter((line) => line.startsWith("switch:"))).toEqual(["switch:codex", "switch:claude"]);
});

test("the phone's cards keep their own run's runtime through 换 agent and the turns after it", async () => {
  const app = await open("./testing/RunLabelsApp.tsx", { ...phone, host: { params: { shell: "phone", tokens: "25" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-sign");
  await app.waitFor("id:thread-title");
  await app.waitFor("id:subagent:sa0");
  expect(runtimes(app)).toEqual(ONE);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);

  await app.press("id:switch-to:Codex");
  await app.waitUntil(() => text(app).includes("switch:codex"));
  expect(runtimes(app)).toEqual(ONE);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);
  expect(app.shows("id:subagent:sa0 >> text:/Codex/")).toBe(false);

  await ask(app, "再来一轮");
  await finished(app);
  const codexReply = labels(app).at(-1)!;
  expect(labels(app).map(([id, runtime]) => [id, runtime])).toEqual([["sa0", "Claude Code"], ["a0", "Claude Code"], [codexReply[0], "Codex"]]);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);

  await app.press("id:switch-to:Claude Code");
  await app.waitUntil(() => text(app).includes("switch:claude"));
  await ask(app, "最后一轮");
  await finished(app);
  expect(labels(app).map(([, runtime]) => runtime)).toEqual(["Claude Code", "Claude Code", "Codex", "Claude Code"]);
  expect(app.shows("id:subagent:sa0 >> text:/子智能体 · Mac mini · Claude Code/")).toBe(true);
});

/** The origin line is two texts ("需要批准 · Mac mini · " and the runtime). */
const CLAUDE_CARDS = [
  "id:approval:ap0 >> text:/需要批准 · Mac mini/", "id:approval:ap0 >> text:Claude Code", "id:question:q0 >> text:/提问 · Mac mini/", "id:question:q0 >> text:Claude Code",
];

test("the desktop's cards, limit notice, subagent tab and task brief keep the run they came from after 换 agent (one assertion per consumer)", async () => {
  const app = await open("./testing/RunLabelsApp.tsx", { ...desktop, host: { params: { cards: "1" } } });
  await app.waitFor("id:thread:t-sign");
  await app.press("id:thread:t-sign");
  await app.waitFor("id:approval:ap0");
  const check = async () => {
    for (const card of CLAUDE_CARDS) expect(app.shows(card)).toBe(true);
    expect(app.shows("id:approval:ap0 >> text:/Codex/")).toBe(false);
    expect(app.shows("id:question:q0 >> text:/Codex/")).toBe(false);
    expect(app.shows("id:limit-notice:ln0 >> text:/因 Claude 用量上限暂停/")).toBe(true);
  };
  await check();
  await app.press("id:switch-to:Codex");
  await app.waitUntil(() => text(app).includes("switch:codex"));
  await check();

  // A subagent tab: its mark and its breadcrumb name what the subagent ran with (Claude Code, Opus), not the thread's now (Codex, GPT-5).
  await app.press("id:open:sa0");
  await app.waitFor("id:split-tab:subagent:t-sign:sa0");
  expect(app.shows("id:split-tab:subagent:t-sign:sa0 >> label:Claude Code")).toBe(true);
  expect(app.shows("id:split-breadcrumb >> text:Mac mini · ~/work/pay-gateway · Opus")).toBe(true);

  // The subtask's child thread: its brief names the run of the main thread that sent it.
  await app.press("id:select:st0");
  await app.waitFor("id:task-brief");
  expect(app.shows("id:task-brief >> text:/主线程的 Claude 派发/")).toBe(true);
});

test("the phone's cards keep the run they came from after 换 agent", async () => {
  const app = await open("./testing/RunLabelsApp.tsx", { ...phone, host: { params: { shell: "phone", cards: "1" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-sign");
  await app.waitFor("id:approval:ap0");
  await app.press("id:switch-to:Codex");
  await app.waitUntil(() => text(app).includes("switch:codex"));
  expect(app.shows("id:approval:ap0 >> text:/Claude Code/")).toBe(true);
  expect(app.shows("id:approval:ap0 >> text:/Codex/")).toBe(false);
  expect(app.shows("id:question:q0 >> text:/Claude Code/")).toBe(true);
  expect(app.shows("id:question:q0 >> text:/Codex/")).toBe(false);
  expect(app.shows("id:limit-notice:ln0 >> text:/因 Claude 用量上限暂停/")).toBe(true);
  await app.press("id:select:st0");
  await app.waitFor("id:task-brief");
  expect(app.shows("id:task-brief >> text:/主线程的 Claude 派发/")).toBe(true);
});


test("the desktop footer shows the actual model reported for the reply's run", async () => {
  const app = await startDesktop({ reportedModel: "actual-model-id" });
  expect(app.texts()).toContain("Mac mini · Claude Code · actual-model-id");
});
