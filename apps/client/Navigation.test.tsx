// Prompt navigator and sidebar hover card (Desktop-Navigation).
//   nsh test Navigation.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { prompts } from "./src/ui/PromptNav";
import { timeline } from "./src/data/fixtures";

const start = async (thread?: string): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:timeline");
  if (thread) {
    await app.press(`id:thread:${thread}`);
    await app.waitFor("id:thread-title");
    await app.wait(50);
  }
  return app;
};
const text = (app: App) => app.texts().join("\n");
const INFO_BG = "#eef4fdff";

test("prompts: one per user message and subtask reply, with waiting marks", () => {
  const list = prompts(timeline("t-dsh"), (id) => id);
  expect(list.map((p) => p.itemId)).toEqual(["dsh-u1", "dsh-u2"]);
  expect(list.map((p) => p.waiting)).toEqual([false, true]); // the waiting secret follows the second
  expect(list[1]).toMatchObject({ from: "iPhone", at: "15:12", text: "继续，key 我来给。" });
  const withReply = prompts([
    ...timeline("t-sync"),
  ].map((i) => (i.kind === "subtask" && i.id === "sync-st1" ? { ...i, replies: [{ text: "就改这里", from: "这台 Mac", at: "10:31", refs: ["sign.py L91–93"] }] } : i)), (id) => id);
  expect(withReply.map((p) => p.to ?? "")).toEqual(["", "dev-vm · Codex"]);
  expect(withReply[1]!.refs).toEqual(["sign.py L91–93"]);
});

test("the rail is hidden with one message and appears with two", async () => {
  const app = await start();
  expect(app.shows("id:prompt-nav")).toBe(false);
  await app.type("id:composer", "再确认一下退款回调");
  await app.submit("id:composer");
  await app.waitFor("id:prompt-nav");
  expect(app.count("id:prompt-nav >> role:button")).toBe(2);
  // The newest prompt is the current one.
  expect(app.shows("label:跳到第 2 条：再确认一下退款回调")).toBe(true);
});

test("ticks: waiting dot, hover tooltip, click jumps and highlights, ⌥↑ / ⌥↓", async () => {
  const app = await start("t-dsh");
  await app.waitFor("id:prompt-nav");
  expect(app.shows("id:nav-waiting:2")).toBe(true);
  expect(app.shows("id:nav-waiting:1")).toBe(false);

  await app.hover("id:nav-tick:1");
  await app.wait(300);
  expect(text(app)).toContain("第 1 / 2 条 · 你 · 这台 Mac · 14:58");
  expect(text(app)).toContain("用 Magpie 路由把 DSH 的流式输出和审批再测一遍。");

  await app.press("id:nav-tick:1");
  expect(app.viewStyle("id:row:dsh-u1")?.backgroundColor).toBe(INFO_BG);
  await app.wait(1_500);
  expect(app.viewStyle("id:row:dsh-u1")?.backgroundColor).toBeUndefined();

  await app.keyboard.press("alt+down");
  expect(app.viewStyle("id:row:dsh-u2")?.backgroundColor).toBe(INFO_BG);
  await app.wait(1_500);
  await app.keyboard.press("alt+up");
  expect(app.viewStyle("id:row:dsh-u1")?.backgroundColor).toBe(INFO_BG);
});

test("a reply to a subtask is a prompt, with its target in the tooltip", async () => {
  const app = await start("t-sync");
  expect(app.shows("id:prompt-nav")).toBe(false);
  await app.waitFor("id:reply:sync-st1");
  await app.press("id:review:sync-st1");
  await app.press("id:diff-line:new:92");
  await app.press("id:diff-attach");
  await app.type("id:composer", "就改这里");
  await app.submit("id:composer");
  await app.waitFor("id:prompt-nav");
  await app.hover("id:nav-tick:2");
  await app.wait(300);
  expect(text(app)).toContain("→ dev-vm · Codex");
  expect(text(app)).toContain("src/pay_core/sign.py");
});

test("sidebar hover card: where and how a thread runs, counts only", async () => {
  const app = await start();
  await app.hover("id:thread:t-pay");
  await app.wait(500);
  const t = text(app);
  for (const s of ["Mac mini · 在线", "Claude Code · Opus · 需审批", "2 个审批等你处理"]) expect(t).toContain(s);
  await app.hover("id:thread:t-dsh");
  await app.wait(500);
  expect(text(app)).toContain("Codex · GPT-5 · 自动");
  expect(text(app)).toContain("3 个密钥等你填写");
  // It shows counts, never message content.
  expect(text(app)).not.toContain("用 Magpie 路由把 DSH 的流式输出和审批再测一遍。");
});

test("two replies in one subtask row are separate prompts; ⌥↑ / ⌥↓ step through them", async () => {
  const app = await start("t-sync");
  await app.waitFor("id:reply:sync-st1");
  for (const reply of ["先改签名", "再补测试"]) {
    // The child picks each reply up and reports done again before the next one.
    await app.waitFor("id:reply:sync-st1", { timeout: 10_000 });
    await app.press("id:reply:sync-st1");
    await app.type("id:composer", reply);
    await app.submit("id:composer");
    await app.waitFor(`text:/${reply}/`);
  }
  await app.waitFor("id:prompt-nav");
  expect(app.count("id:prompt-nav >> role:button")).toBe(3);
  await app.press("id:nav-tick:3");
  expect(app.shows("id:nav-tick:3 >> id:nav-current")).toBe(true);
  await app.keyboard.press("alt+up");
  expect(app.shows("id:nav-tick:2 >> id:nav-current")).toBe(true);
  await app.keyboard.press("alt+up");
  expect(app.shows("id:nav-tick:1 >> id:nav-current")).toBe(true);
  await app.keyboard.press("alt+down");
  expect(app.shows("id:nav-tick:2 >> id:nav-current")).toBe(true);
  await app.keyboard.press("alt+down");
  expect(app.shows("id:nav-tick:3 >> id:nav-current")).toBe(true);
});
