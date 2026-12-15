// The approval card's choices (Desktop-Interactions · 审批), and the safety of the ones that remember. Only 批准一次 sends at
// once; the scopes that remember are the items of one dropdown (本会话都允许 ⌄) and each first shows the EXACT bound action
// and its scope and waits for 确认, pinned to the request and its bind; the keys ⏎ S A ⌫ Esc act on the card that has the keyboard focus, never the hovered one. A press
// locks the whole card, with a ring on the pressed button only, until the store retires the request. Several waiting
// requests are one open card and a row each (testing/approvalQueue.ts opens one with 显示).
// Headless: `nsh test ApprovalChoices.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { show } from "./testing/approvalQueue";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/ApprovalChoicesApp.tsx", { platform: "macos", width: 1440, height: 2400, clock: {}, host: { params } });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:approval:itm_c1");
  await app.wait(2000);
  return app;
};
const text = (app: App) => app.texts().join("\n");
const SCOPES = ["session", "project", "machine", "server_readonly"] as const;
/** Opens the card's one dropdown (本会话都允许 ⌄) and chooses an item: the confirmation of that scope opens. */
const allow = async (app: App, id: string, scope: (typeof SCOPES)[number]) => {
  await app.press(`id:allow-menu:${id}`);
  await app.press(`id:scope:${id}:${scope}`);
};
/** The titles of the dropdown's items as the screen lists them, top to bottom (duplicates would show twice). */
const TITLES = ["本次会话总是允许", "本项目总是允许", "本机总是允许", "信任 berth 的所有只读工具"];
const shownItems = (app: App) => app.texts().filter((t) => TITLES.includes(t));
/** The scopes the card's dropdown lists, in order; the menu is closed again (Esc). */
const itemsOf = async (app: App, id: string) => {
  if (app.count(`id:allow-menu:${id}`) === 0) return [];
  await app.press(`id:allow-menu:${id}`);
  await app.waitFor(`id:allow-full-access:${id}`);
  const items = SCOPES.filter((scope) => app.count(`id:scope:${id}:${scope}`) > 0);
  await app.keyboard.press("escape");
  return items;
};
/** The signed approvals the card sent: "item:decision:scope:bind". */
const calls = (app: App) => app.texts().find((t) => /^itm_\w+:(approve|decline|trust)/.test(t))?.split(" | ") ?? [];
/** Arms the card the way a person does: a click on it, then Tab onto its first button (focus on the card body arms nothing). */
const focus = async (app: App, id: string) => {
  await show(app, id);
  await app.drag(`id:approval:${id} >> text:/需要批准/`, { x: 0, y: 0 });
  for (let tabs = 0; tabs < 3 && app.count(`id:approve:${id}:hint`) === 0; tabs++) await app.keyboard.press("tab");
  await app.waitFor(`id:approve:${id}:hint`);
};

test("native browser consent shows decline without an unsupported feedback field", async () => {
  const app = await start({ nativeBrowser: "1" });
  const id = "itm_native_browser";
  await show(app, id);
  expect(app.shows(`id:deny-feedback:${id}`)).toBe(false);
  await app.waitUntil(() => app.enabled(`id:decline:${id}`));
  await app.press(`id:decline:${id}`);
  expect(calls(app)).toEqual([`${id}:decline:once:bind_browser`]);
});

for (const withFeedback of [false, true]) {
  test(`native Codex command ${withFeedback ? "explicitly sends next-turn feedback" : "can decline normally even with an unsent draft"}`, async () => {
    const app = await start({ nextTurnFeedback: "1" });
    const id = "itm_native_feedback";
    const input = `id:deny-feedback:${id}`;
    const send = `id:deny-feedback-send:${id}`;
    await show(app, id);
    await app.waitFor(send);
    expect(app.shows(`${send} >> text:拒绝并发起下一轮`)).toBe(true);
    expect(app.enabled(send)).toBe(false);
    await app.type(input, "先检查测试结果");
    await app.wait(600);
    if (withFeedback) {
      await app.press(send);
      await app.waitFor("text:/拒绝说明：先检查测试结果/");
    } else {
      await app.press(`id:decline:${id}`);
      await app.waitFor(`id:receipt-toggle:${id}`);
      expect(app.shows("text:/拒绝说明：先检查测试结果/")).toBe(false);
    }
    expect(calls(app)).toEqual([`${id}:decline:once:bind_native_feedback`]);
  });
}

test("a choice is shown only when the signed request offers its scope", async () => {
  const app = await start();
  const counts = async (id: string) => {
    await show(app, id);
    return [app.count(`id:approve:${id}`), app.count(`id:decline:${id}`), app.count(`id:allow-menu:${id}`)];
  };
  // approve, decline, and always-present 允许更多 menu for all; remembered scope items match only what the record offers.
  expect(await counts("itm_c1")).toEqual([1, 1, 1]);
  expect(await itemsOf(app, "itm_c1")).toEqual(["session", "project", "machine"]);
  expect(await counts("itm_c2")).toEqual([1, 1, 1]);
  expect(await itemsOf(app, "itm_c2")).toEqual(["session"]);
  expect(await counts("itm_c3")).toEqual([1, 1, 1]);
  expect(await itemsOf(app, "itm_c3")).toEqual([]);
  expect(await counts("itm_c4")).toEqual([1, 1, 1]);
  expect(await itemsOf(app, "itm_c4")).toEqual(["machine"]);
  expect(await counts("itm_c5")).toEqual([1, 1, 1]);
  expect(await itemsOf(app, "itm_c5")).toEqual(["project"]);
  // Shell text and network grants are never remembered, whatever scopes the record lists (menu shows only 本线程不再询问).
  for (const id of ["itm_c7", "itm_c8"]) {
    await show(app, id);
    expect(app.count(`id:approve:${id}`)).toBe(1);
    expect(app.count(`id:allow-menu:${id}`)).toBe(1);
    expect(await itemsOf(app, id)).toEqual([]);
  }
  // The old separate buttons are gone: the dropdown is the only control that remembers.
  for (const id of ["itm_c1", "itm_c2"]) {
    await show(app, id);
    expect(app.count(`id:allow-session:${id}`)).toBe(0);
    expect(app.count(`id:allow-machine:${id}`)).toBe(0);
  }
});

test("the dropdown reads 允许更多 with a chevron; each item says exactly what it grants, never a class of actions or a wider scope", async () => {
  const app = await start();
  await show(app, "itm_c1");
  expect(app.shows("id:allow-menu:itm_c1 >> text:允许更多")).toBe(true);
  expect(app.texts()).not.toContain("本会话始终允许");
  expect(app.texts()).not.toContain("始终允许此类");
  await app.press("id:allow-menu:itm_c1");
  await app.waitFor("id:scope:itm_c1:session");
  expect(app.shows("id:scope:itm_c1:session >> text:本次会话总是允许")).toBe(true);
  expect(app.shows("id:scope:itm_c1:project >> text:本项目总是允许")).toBe(true);
  expect(app.shows("id:scope:itm_c1:machine >> text:本机总是允许")).toBe(true);
  expect(app.count("id:allow-full-access:itm_c1")).toBe(1);
  // The items are listed once each, in the order the scopes widen.
  expect(shownItems(app)).toEqual(TITLES.slice(0, 3));
  await app.keyboard.press("escape");
  // A card whose request offers only project scope still reads 允许更多 and offers project + 本线程不再询问.
  await show(app, "itm_c5");
  expect(app.shows("id:allow-menu:itm_c5 >> text:允许更多")).toBe(true);
  // The server-wide trust is the one wider item and names itself as such.
  await show(app, "itm_c12");
  await app.press("id:allow-menu:itm_c12");
  await app.waitFor("id:scope:itm_c12:server_readonly");
  expect(app.shows("id:scope:itm_c12:server_readonly >> text:信任 berth 的所有只读工具")).toBe(true);
  expect(shownItems(app)).toEqual([TITLES[0], TITLES[2], TITLES[3]]);
});

test("a remembered scope shows exactly the bound action and sends nothing until 确认", async () => {
  const app = await start();
  await app.wait(2000);
  await allow(app, "itm_c1", "project");
  // Exactly the command as bound: no prefix rule, no wildcard, nothing broader.
  expect(app.texts()).toContain("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：此项目");
  expect(text(app)).not.toContain(":*");
  expect(text(app)).not.toContain("Bash(");
  expect(calls(app)).toEqual([]);
  // Both scopes are offered: the narrower is chosen, the person can choose the other.
  await app.press("id:remember-scope:itm_c1:machine");
  expect(app.texts()).toContain("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：这台机器");
  expect(calls(app)).toEqual([]);
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c1");
  await app.waitFor("id:approval:itm_c1 >> text:（始终 · 这台机器）");
  expect(app.shows("id:approval:itm_c1 >> text:运行 bun test src/math.test.ts")).toBe(true);
  expect(calls(app)).toEqual(["itm_c1:approve_once:machine:bind_c1"]);
});

test("本会话始终允许 also asks first; cancelling sends nothing", async () => {
  const app = await start();
  await app.wait(2000);
  await allow(app, "itm_c1", "session");
  expect(app.texts()).toContain("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：本会话");
  expect(app.count("id:remember-scope:itm_c1:machine")).toBe(0);
  expect(calls(app)).toEqual([]);
  await app.press("id:remember-cancel:itm_c1");
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(calls(app)).toEqual([]);
  await app.wait(2000);
  await allow(app, "itm_c1", "session");
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c1");
  // 本会话 is its own word in the receipt, not the plain once.
  await app.waitFor("id:approval:itm_c1 >> text:（本会话）");
  expect(app.shows("id:approval:itm_c1 >> text:你批准了")).toBe(true);
  expect(calls(app)).toEqual(["itm_c1:approve_session:session:bind_c1"]);
});

test("批准一次 sends at once, with the bind it was reviewed against; a decline makes no rule", async () => {
  const app = await start();
  await show(app, "itm_c3");
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(app.shows("id:approval:itm_c3 >> text:读取 math.ts")).toBe(true);
  expect(app.count("id:receipt-trail:itm_c3")).toBe(0);
  expect(calls(app)).toEqual(["itm_c3:approve_once:once:bind_c3"]);
  await show(app, "itm_c4");
  await app.wait(2000);
  await app.press("id:decline:itm_c4");
  await app.waitFor("id:approval:itm_c4 >> text:你拒绝了");
  expect(app.count("id:revoke:itm_c4")).toBe(0);
});

test("every approve path goes through the signing store call, never around it", async () => {
  const app = await start();
  // Button, remembered scope with 确认, and the key A (which only opens the confirmation) then 确认 each end in one signed
  // `approve` with the bound request.
  await app.wait(2000);
  await app.press("id:approve:itm_c1");
  await show(app, "itm_c2");
  await app.wait(2000);
  await allow(app, "itm_c2", "session");
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c2");
  await show(app, "itm_c5");
  await app.wait(2000);
  await allow(app, "itm_c5", "project");
  await app.waitFor("id:remember:itm_c5");
  expect(calls(app)).toHaveLength(2);
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c5");
  await app.waitFor("id:approval:itm_c5 >> text:你批准了");
  expect(calls(app)).toEqual(["itm_c1:approve_once:once:bind_c1", "itm_c2:approve_session:session:bind_c2", "itm_c5:approve_once:project:bind_c5"]);
  // The row of a waiting request has no decision of its own: 显示 only opens it.
  expect(app.count("id:approve:itm_c7")).toBe(0);
  await app.press("id:approval-show:itm_c7");
  expect(app.count("id:approve:itm_c7")).toBe(1);
  expect(calls(app)).toHaveLength(3);
});

test("the exact action keeps argument boundaries, for a file edit and a program that can delete things", async () => {
  const app = await start();
  await show(app, "itm_c2");
  await app.wait(2000);
  await allow(app, "itm_c2", "session");
  expect(app.texts()).toContain("将记住这一个精确操作：编辑 src/ui/panel.ts · 范围：本会话");
  await show(app, "itm_c4");
  await app.wait(2000);
  await allow(app, "itm_c4", "machine");
  expect(app.texts()).toContain("将记住这一个精确操作：运行 rm -rf 'build dir' · 范围：这台机器");
  await show(app, "itm_c5");
  await app.wait(2000);
  await allow(app, "itm_c5", "project");
  expect(app.texts()).toContain('将记住这一个精确操作：调用 berth.deploy {"service":"relay"} · 范围：此项目');
});

test("a confirmation is cancelled, with a notice and nothing sent, when the project offer changed under it", async () => {
  const app = await start();
  await app.wait(2000);
  await allow(app, "itm_c1", "project");
  expect(app.texts()).toContain("将记住这一个精确操作：运行 bun test src/math.test.ts · 范围：此项目");
  // The writer re-writes the request without the project scope (and with a new bind): machine must not be substituted.
  await app.press("id:probe-drop-project");
  await app.waitFor("id:approval-notice:itm_c1");
  expect(app.texts()).toContain("选项已变化，请重新选择");
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(calls(app)).toEqual([]);
  // The new choices are shown and still need their own confirmation.
  await app.wait(2000);
  expect(await itemsOf(app, "itm_c1")).toEqual(["session", "machine"]);
  expect(app.count("id:approve:itm_c1")).toBe(1);
});

test("a confirmation is cancelled when the bind changed or the request was resolved", async () => {
  const app = await start();
  await show(app, "itm_c5");
  await app.wait(2000);
  await allow(app, "itm_c5", "project");
  await app.press("id:probe-new-bind");
  await app.waitFor("id:approval-notice:itm_c5");
  expect(app.count("id:remember:itm_c5")).toBe(0);
  await show(app, "itm_c2");
  await app.wait(2000);
  await allow(app, "itm_c2", "session");
  await app.press("id:probe-resolve");
  // A record with no decider is the neutral 已批准, not "you".
  await app.waitFor("id:approval:itm_c2 >> text:已批准");
  expect(app.count("id:remember:itm_c2")).toBe(0);
  expect(calls(app)).toEqual([]);
});

test("an approval that made a rule offers 撤销 when the source can revoke it", async () => {
  const app = await start();
  // Decided by a device the client cannot vouch for as its own: the neutral 已批准, never 你.
  expect(app.shows("id:approval:itm_c6 >> text:已批准")).toBe(true);
  expect(app.shows("id:approval:itm_c6 >> text:运行 bun run typecheck")).toBe(true);
  expect(app.shows("id:approval:itm_c6 >> text:（始终）")).toBe(false);
  await app.press("id:receipt-toggle:itm_c6");
  expect(app.texts().some((t) => t.includes("已记住这条规则"))).toBe(true);
  // Opening the details moved the row: 撤销 waits out the press delay again.
  await app.wait(2000);
  await app.press("id:revoke:itm_c6");
  await app.waitFor("id:revoked:itm_c6");
  expect(app.count("id:revoke:itm_c6")).toBe(0);
  // A plain approval made no rule.
  await show(app, "itm_c3");
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(app.count("id:revoke:itm_c3")).toBe(0);
});

test("nothing has the keyboard focus until the person clicks or tabs: no key, Space and ⏎ included, decides anything", async () => {
  const app = await start();
  for (const key of ["enter", "space", "s", "a", "backspace", "escape"]) await app.keyboard.press(key);
  expect(calls(app)).toEqual([]);
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(app.count("id:approve:itm_c1")).toBe(1);
  expect(app.count("id:approve:itm_c1:hint")).toBe(0);
});

test("keys do nothing while no approval card has the focus, and the hovered card never takes them", async () => {
  const app = await start();
  // Hovering a waiting row shows no hints and gives it no keys.
  await app.hover("id:approval-queued:itm_c2");
  for (const key of ["enter", "s", "a", "backspace", "escape"]) await app.keyboard.press(key);
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approve:itm_c1")).toBe(1);
  expect(app.count("id:approve:itm_c2")).toBe(0);
});

test("single keys S and A never trigger always-allow; menu selection opens confirmation, Esc closes it, 确认 confirms it", async () => {
  const app = await start();
  await focus(app, "itm_c2");
  expect(app.shows("id:approve:itm_c2:hint")).toBe(true);
  // The earlier request waits as a row: hovering it changes nothing and gives it no keys.
  await app.hover("id:approval-queued:itm_c1");
  // S and A do NOT trigger always-allow (P1 #3).
  await app.keyboard.press("s");
  await app.keyboard.press("a");
  expect(app.count("id:remember:itm_c2")).toBe(0);
  expect(calls(app)).toEqual([]);
  // Selecting from 允许更多 opens the confirmation and sends nothing; Esc closes it without declining.
  await allow(app, "itm_c2", "session");
  await app.waitFor("id:remember:itm_c2");
  expect(calls(app)).toEqual([]);
  await app.keyboard.press("escape");
  expect(app.count("id:remember:itm_c2")).toBe(0);
  expect(app.count("id:approve:itm_c2")).toBe(1);
  expect(calls(app)).toEqual([]);
  await allow(app, "itm_c2", "session");
  await app.waitFor("id:remember:itm_c2");
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c2");
  await app.waitFor("id:approval:itm_c2 >> text:（本会话）");
  expect(calls(app)).toEqual(["itm_c2:approve_session:session:bind_c2"]);
  // The oldest request opens again once this one is decided.
  expect(app.count("id:approve:itm_c1")).toBe(1);
});

test("a stray click on the card, then ⏎ or Space, approves nothing; armed by a Tab onto a button, ⌫ declines", async () => {
  const app = await start();
  await show(app, "itm_c3");
  // A click on the card body focuses the card and arms nothing: no hints, no key decides.
  await app.drag("id:approval:itm_c3 >> text:/需要批准/", { x: 0, y: 0 });
  for (const key of ["enter", "space", "backspace", "s", "a"]) await app.keyboard.press(key);
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approve:itm_c3:hint")).toBe(0);
  // Tab goes to 批准一次 (the card does not trap it); that arms the card, and a key not offered still does nothing.
  for (let tabs = 0; tabs < 3 && app.count("id:approve:itm_c3:hint") === 0; tabs++) await app.keyboard.press("tab");
  await app.waitFor("id:approve:itm_c3:hint");
  await app.keyboard.press("s");
  await app.keyboard.press("a");
  expect(app.count("id:remember:itm_c3")).toBe(0);
  expect(calls(app)).toEqual([]);
  await app.keyboard.press("backspace");
  await app.waitFor("id:approval:itm_c3 >> text:你拒绝了");
});

test("a press on the header takes the focus for the card and is not a keyboard stop of its own; a press on a control or in the field does not", async () => {
  const app = await start();
  await show(app, "itm_c3");
  // The header press focuses the card and arms nothing; a Tab reaches 批准一次 (the header is no stop of its own on the way), and
  // Shift+Tab comes back to the card, which disarms it.
  await app.drag("id:approval:itm_c3 >> text:/需要批准/", { x: 0, y: 0 });
  expect(app.count("id:approve:itm_c3:hint")).toBe(0);
  for (let tabs = 0; tabs < 3 && app.count("id:approve:itm_c3:hint") === 0; tabs++) await app.keyboard.press("tab");
  await app.waitFor("id:approve:itm_c3:hint");
  await app.keyboard.press("shift+tab");
  expect(app.count("id:approve:itm_c3:hint")).toBe(0);
  expect(calls(app)).toEqual([]);
  // A press on a control of the card is that control's own and leaves the card unarmed and unfocused for it: the menu opens, and a
  // key does not decide until a Tab arms the card.
  await show(app, "itm_c5");
  await app.type("id:deny-feedback:itm_c5", "as");
  expect(app.value("id:deny-feedback:itm_c5")).toBe("as");
  expect(calls(app)).toEqual([]);
});

test("keys typed in a field never decide anything", async () => {
  const app = await start();
  await show(app, "itm_c5");
  await app.type("id:deny-feedback:itm_c5", "as");
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(app.count("id:remember:itm_c5")).toBe(0);
  expect(calls(app)).toEqual([]);
});

test("a double click on 确认 signs once; the second press finds the control disabled", async () => {
  const app = await start();
  await app.wait(2000);
  await allow(app, "itm_c1", "session");
  await app.press("id:probe-slow");
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c1");
  // The whole card is locked, with the ring on 确认 only.
  await app.waitFor("id:remember-confirm:itm_c1:busy");
  expect(app.count("id:approve:itm_c1:busy")).toBe(0);
  expect(app.count("id:decline:itm_c1:busy")).toBe(0);
  await expect(app.press("id:remember-confirm:itm_c1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:approve:itm_c1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(calls(app)).toEqual(["itm_c1:approve_session:session:bind_c1"]);
  await app.press("id:probe-release");
  await app.waitFor("id:approval:itm_c1 >> text:（本会话）");
  expect(calls(app)).toEqual(["itm_c1:approve_session:session:bind_c1"]);
  expect(app.texts()).not.toContain("选项已变化，请重新选择");
});

test("a double key press signs once and the keys are ignored while it is in flight", async () => {
  const app = await start();
  await app.press("id:probe-slow");
  await focus(app, "itm_c3");
  await app.keyboard.press("backspace");
  await app.waitFor("id:decline:itm_c3:busy");
  await app.keyboard.press("backspace");
  await app.keyboard.press("escape");
  expect(calls(app)).toEqual(["itm_c3:decline:once:bind_c3"]);
  await app.press("id:probe-release");
  await app.waitFor("id:approval:itm_c3 >> text:你拒绝了");
  expect(calls(app)).toEqual(["itm_c3:decline:once:bind_c3"]);
  expect(app.texts()).not.toContain("选项已变化，请重新选择");
});

test("pressing a choice locks the whole card with a ring on the pressed button only, until the record answers", async () => {
  const app = await start();
  await show(app, "itm_c3");
  await app.press("id:probe-hold");
  await app.wait(2000);
  await app.press("id:decline:itm_c3");
  await app.waitFor("id:decline:itm_c3:busy");
  // Only the pressed button shows the ring; every other control of the card is disabled.
  expect(app.count("id:approve:itm_c3:busy")).toBe(0);
  await expect(app.press("id:approve:itm_c3")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:decline:itm_c3")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  // The writer took it, and the card stays locked: nothing says "denied" before the signed record does.
  await app.wait(300);
  expect(calls(app)).toEqual(["itm_c3:decline:once:bind_c3"]);
  expect(app.count("id:decline:itm_c3:busy")).toBe(1);
  expect(app.count("id:receipt-lead:itm_c3")).toBe(0);
  expect(app.texts()).not.toContain("你拒绝了");
  await app.keyboard.press("enter");
  await app.keyboard.press("backspace");
  expect(calls(app)).toHaveLength(1);
  // The record lands: the card becomes the receipt, and was signed once.
  await app.press("id:probe-land");
  await app.waitFor("id:approval:itm_c3 >> text:你拒绝了");
  expect(app.count("id:decline:itm_c3:busy")).toBe(0);
  expect(calls(app)).toHaveLength(1);
});

test("a decision the record never shows unlocks the card after a while, with a notice, instead of staying stuck", async () => {
  const app = await start();
  await show(app, "itm_c3");
  await app.press("id:probe-hold");
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approve:itm_c3:busy");
  await app.wait(9_000);
  expect(app.count("id:approve:itm_c3:busy")).toBe(1);
  await app.wait(2_000);
  await app.waitFor("id:approval-notice:itm_c3");
  expect(app.texts()).toContain("还没有收到确认。先发出的决定可能仍会生效，再次提交以先到的为准");
  expect(app.count("id:approve:itm_c3:busy")).toBe(0);
});

test("a failure releases the latch and shows the real error; only a stale request says the options changed", async () => {
  const app = await start();
  await show(app, "itm_c3");
  await app.press("id:probe-fail");
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approval-notice:itm_c3");
  expect(app.texts()).toContain("没能发送：boom");
  expect(app.texts()).not.toContain("选项已变化，请重新选择");
  expect(app.count("id:approve:itm_c3:busy")).toBe(0);
  // The latch is released: the same control works again.
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(calls(app)).toHaveLength(2);
  await app.press("id:probe-stale");
  await show(app, "itm_c4");
  await app.wait(2000);
  await app.press("id:approve:itm_c4");
  await app.waitFor("id:approval-notice:itm_c4");
  expect(app.texts().filter((t) => t === "选项已变化，请重新选择")).toHaveLength(1);
  expect(app.count("id:approve:itm_c4")).toBe(1);
});

test("declining an MCP tool with words locks the card with the ring in the field, and sends them", async () => {
  const app = await start();
  await show(app, "itm_c5");
  await app.press("id:probe-hold");
  await app.type("id:deny-feedback:itm_c5", "先部署到 staging");
  await app.submit("id:deny-feedback:itm_c5");
  await app.waitFor("id:deny-feedback:itm_c5:busy");
  await expect(app.press("id:approve:itm_c5")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(calls(app)).toEqual(["itm_c5:decline:once:bind_c5"]);
  await app.press("id:probe-land");
  await app.waitFor("id:approval:itm_c5 >> text:你拒绝了");
  expect(app.shows("id:approval:itm_c5 >> text:你的回复：先部署到 staging")).toBe(true);
});

/** What a screen reader was told. */
const heard = (app: App) => app.texts().filter((t) => t.includes("需要你批准：") || t.includes("个审批在等你")).flatMap((t) => t.split(" | "));

test("a screen reader hears every arrival once; a row only waits and showing it again announces nothing", async () => {
  const app = await start();
  expect(heard(app).length).toBeGreaterThan(0);
  await app.press("id:probe-arrive");
  await app.waitFor("id:approval-queued:itm_c9");
  expect(heard(app)).toContain("需要你批准：运行 echo hi");
  await app.press("id:approval-show:itm_c9");
  await app.waitFor("id:approve:itm_c9");
  await app.press("id:approval-show:itm_c1");
  await app.press("id:approval-show:itm_c9");
  expect(heard(app).filter((t) => t === "需要你批准：运行 echo hi")).toHaveLength(1);
  // Showing a card is not deciding it: nothing was signed.
  expect(calls(app)).toEqual([]);
});

test("an arriving approval never takes the focus from the field the person is typing in, however it opens", async () => {
  const app = await start();
  await app.type("id:composer", "ab");
  await app.press("id:probe-arrive");
  await app.waitFor("id:approval-queued:itm_c9");
  // The keys go on into the composer, the letters of the card's own shortcuts included; nothing was decided.
  await app.type("id:composer", "as");
  expect(app.value("id:composer")).toBe("abas");
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(calls(app)).toEqual([]);
  // 显示 is a press elsewhere, but the card it opens still does not grab the keyboard: typing goes on where it was.
  await app.press("id:approval-show:itm_c9");
  await app.waitFor("id:approve:itm_c9");
  await app.type("id:composer", "z");
  expect(app.value("id:composer")).toBe("abasz");
  expect(calls(app)).toEqual([]);
});

test("a decision the record never shows, after the person left the thread, still unlocks the card", async () => {
  const app = await start();
  await show(app, "itm_c3");
  await app.press("id:probe-hold");
  await app.wait(2000);
  await app.press("id:approve:itm_c3");
  await app.waitFor("id:approve:itm_c3:busy");
  await app.press("id:thread:t-deploy");
  await app.waitFor("id:thread-title");
  await app.wait(11_000);
  await app.press("id:thread:t-pay");
  await app.waitFor("id:timeline");
  await show(app, "itm_c3");
  expect(app.count("id:approve:itm_c3:busy")).toBe(0);
  expect(app.enabled("id:approve:itm_c3")).toBe(true);
});

test("a long exact action cannot be confirmed as a durable grant before it is expanded, and says how much is hidden", async () => {
  const app = await start();
  await show(app, "itm_c10");
  await app.wait(2000);
  await allow(app, "itm_c10", "session");
  await app.waitFor("id:remember-hidden:itm_c10");
  expect(app.texts().some((t) => /^还有 \d+ 个字符未显示，展开后才能确认$/.test(t))).toBe(true);
  await app.wait(2000);
  await expect(app.press("id:remember-confirm:itm_c10")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  // 确认 is disabled while the action is cut, so no focus can reach it and ⏎ or Space cannot press it (nothing here is armed either).
  await app.keyboard.press("enter");
  await app.keyboard.press("space");
  expect(calls(app)).toEqual([]);
  await app.press("id:remember-expand:itm_c10");
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c10");
  await app.waitFor("id:approval:itm_c10 >> text:（本会话）");
  expect(calls(app)).toHaveLength(1);
});

test("a cut command describes what is hidden and requires full text before approval", async () => {
  const app = await start();
  await show(app, "itm_c11");
  await app.wait(2000);
  expect(app.texts()).toContain("还有 2 行未显示");
  await expect(app.press("id:approve:itm_c11")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(calls(app)).toEqual([]);
  await app.press("id:command-toggle:itm_c11");
  expect(app.count("id:command-hidden:itm_c11")).toBe(0);
  await app.waitUntil(() => app.enabled("id:approve:itm_c11"));
  await show(app, "itm_c10");
  expect(app.texts().some((t) => /^还有 \d+ 个字符未显示$/.test(t))).toBe(true);
});

test("⏎ is only the focused button's own press: on 批准一次 with a confirmation open it approves once (that button's own, narrower press) and never confirms the rule", async () => {
  const app = await start();
  // Open the confirmation via 允许更多, then return focus to 批准一次: ⏎ presses 批准一次 (once, no rule), never 确认.
  await allow(app, "itm_c1", "project");
  await app.waitFor("id:remember:itm_c1");
  await focus(app, "itm_c1");
  // The confirmation moved the buttons: ⏎ right now finds them off and decides nothing; once they settle it is the focused button's press.
  await app.wait(2000);
  await app.keyboard.press("enter");
  await app.waitFor("id:approval:itm_c1 >> text:你批准了");
  expect(calls(app)).toEqual(["itm_c1:approve_once:once:bind_c1"]);
  expect(app.count("id:receipt-trail:itm_c1")).toBe(0);
});

test("a confirmation that has just opened is not confirmed by the press that follows it at once", async () => {
  const app = await start();
  await allow(app, "itm_c1", "session");
  // The confirmation has only just opened: its button is off (disabled) for the press delay, and a key press finds it off too.
  await expect(app.press("id:remember-confirm:itm_c1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(calls(app)).toEqual([]);
  expect(app.count("id:remember:itm_c1")).toBe(1);
  await app.wait(2000);
  await app.press("id:remember-confirm:itm_c1");
  await app.waitFor("id:approval:itm_c1 >> text:（本会话）");
  expect(calls(app)).toEqual(["itm_c1:approve_session:session:bind_c1"]);
});

test("Esc closes the open menu and does not decline; the menu button arms nothing", async () => {
  const app = await start();
  await focus(app, "itm_c12");
  // Tab from 批准一次 directly onto 允许更多 (immediately next to 批准一次) and open it with its own press.
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("id:scope:itm_c12:session");
  expect(app.count("id:approve:itm_c12:hint")).toBe(0);
  await app.keyboard.press("backspace");
  await app.keyboard.press("s");
  expect(calls(app)).toEqual([]);
  expect(app.count("id:remember:itm_c12")).toBe(0);
  await app.keyboard.press("escape");
  expect(app.count("id:scope:itm_c12:session")).toBe(0);
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approve:itm_c12")).toBe(1);
});

test("the expand toggle arms nothing: a habitual Backspace after it declines nothing", async () => {
  const app = await start();
  await show(app, "itm_c11");
  await app.press("id:command-toggle:itm_c11");
  await app.keyboard.press("backspace");
  await app.keyboard.press("escape");
  await app.keyboard.press("s");
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approve:itm_c11")).toBe(1);
  expect(app.count("id:approve:itm_c11:hint")).toBe(0);
});

test("a request re-written a moment before a press is not signed: the card holds, says so, and signs what was seen after", async () => {
  const app = await start();
  await show(app, "itm_c5");
  await app.press("id:probe-new-bind");
  // Within the dwell the buttons are off (dimmed and disabled, with no line that would move them); nothing is sent.
  expect(app.enabled("id:approve:itm_c5")).toBe(false);
  await expect(app.press("id:approve:itm_c5")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:decline:itm_c5")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(calls(app)).toEqual([]);
  // After the dwell the new request counts as seen, and is what is signed.
  await app.wait(2000);
  expect(app.enabled("id:approve:itm_c5")).toBe(true);
  await app.press("id:approve:itm_c5");
  await app.waitFor("id:approval:itm_c5 >> text:你批准了");
  expect(calls(app)).toEqual(["itm_c5:approve_once:once:bind_c5_new"]);
});

test("a waiting request's row has no decision of its own, and showing it, one after another, signs nothing", async () => {
  const app = await start();
  for (const id of ["itm_c2", "itm_c3", "itm_c4"]) {
    expect(app.count(`id:approve:${id}`)).toBe(0);
    expect(app.count(`id:decline:${id}`)).toBe(0);
    expect(app.count(`id:allow-menu:${id}`)).toBe(0);
    await app.press(`id:approval-show:${id}`);
    await app.waitFor(`id:approve:${id}`);
    // The card that is now open is waiting for the person: it decided nothing by opening.
    expect(app.count(`id:approval-queued:${id}`)).toBe(0);
  }
  expect(calls(app)).toEqual([]);
  expect(app.count("id:revoke:itm_c4")).toBe(0);
});

test("decline with words in the window after a rewrite: the field is off, Enter in it signs nothing, and after the dwell the new request is what is declined", async () => {
  const app = await start();
  await show(app, "itm_c5");
  await app.type("id:deny-feedback:itm_c5", "先部署到 staging");
  await app.press("id:probe-new-bind");
  expect(app.enabled("id:approve:itm_c5")).toBe(false);
  // The real input and Enter, inside the window: refused (the field is disabled, and the handler would refuse anyway).
  await app.submit("id:deny-feedback:itm_c5").catch(() => {});
  await app.keyboard.press("enter");
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approve:itm_c5:busy")).toBe(0);
  await app.wait(2000);
  await app.submit("id:deny-feedback:itm_c5");
  await app.waitFor("id:approval:itm_c5 >> text:你拒绝了");
  // The decline carries the bind that was reviewed, so the source refuses it for any other.
  expect(calls(app)).toEqual(["itm_c5:decline:once:bind_c5_new"]);
});

test("a card that has just appeared holds its controls: pressing or Space / ⏎ right after the card before it was decided signs nothing", async () => {
  const app = await start();
  await app.press("id:approve:itm_c1");
  await app.waitFor("id:approval:itm_c1 >> text:你批准了");
  // The next waiting request opened in its place; it was never seen. Its controls are off, and a quick double press does nothing.
  await app.waitFor("id:approve:itm_c2");
  await expect(app.press("id:approve:itm_c2")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:decline:itm_c2")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.keyboard.press("space");
  await app.keyboard.press("enter");
  await app.keyboard.press("enter");
  expect(calls(app)).toEqual(["itm_c1:approve_once:once:bind_c1"]);
  await app.wait(2000);
  expect(app.enabled("id:approve:itm_c2")).toBe(true);
  await app.press("id:approve:itm_c2");
  await app.waitFor("id:approval:itm_c2 >> text:你批准了");
});

test("拒绝 shows both its keys (⌫ and Esc), and every armed card shows what its keys do", async () => {
  const app = await start();
  await focus(app, "itm_c3");
  expect(app.count("id:decline:itm_c3:hint")).toBe(1);
  expect(app.texts()).toContain("⌫ Esc");
  // The rule (documented in ApprovalCard.tsx): armed on any decision button, the keys S A ⌫ Esc act, and each button
  // shows its own key, so a person who sees ⌫ on 拒绝 knows what Backspace does (it only ever denies).
  expect(app.count("id:approve:itm_c3:hint")).toBe(1);
});

test("the dropdown never shows single-key hints and S/A never open always-allow confirmations", async () => {
  const app = await start();
  await show(app, "itm_c2");
  expect(app.count("id:allow-menu:itm_c2:hint")).toBe(0);
  await focus(app, "itm_c2");
  expect(app.count("id:allow-menu:itm_c2:hint")).toBe(0);
  await show(app, "itm_c1");
  await focus(app, "itm_c1");
  expect(app.count("id:allow-menu:itm_c1:hint")).toBe(0);
  await app.keyboard.press("a");
  await app.keyboard.press("s");
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(calls(app)).toEqual([]);
});

test("choosing a dropdown item closes the menu and asks to confirm exactly that scope; nothing is signed", async () => {
  const app = await start();
  await show(app, "itm_c12");
  await app.press("id:allow-menu:itm_c12");
  await app.waitFor("id:scope:itm_c12:machine");
  expect(shownItems(app)).toEqual([TITLES[0], TITLES[2], TITLES[3]]);
  await app.press("id:scope:itm_c12:machine");
  expect(app.count("id:scope:itm_c12:machine")).toBe(0);
  expect(app.texts()).toContain('将记住这一个精确操作：调用 berth.list_logs {"service":"relay"} · 范围：这台机器');
  expect(calls(app)).toEqual([]);
});

test("a press outside the dropdown closes it, and so does Esc, without deciding anything", async () => {
  const app = await start();
  await show(app, "itm_c1");
  await app.press("id:allow-menu:itm_c1");
  await app.waitFor("id:scope:itm_c1:session");
  // Any pressable elsewhere on the screen (a harmless test probe): the menu closes and the card is still waiting.
  await app.press("id:probe-release");
  expect(app.count("id:scope:itm_c1:session")).toBe(0);
  await app.press("id:allow-menu:itm_c1");
  await app.waitFor("id:scope:itm_c1:session");
  await app.keyboard.press("escape");
  expect(app.count("id:scope:itm_c1:session")).toBe(0);
  expect(app.count("id:remember:itm_c1")).toBe(0);
  expect(calls(app)).toEqual([]);
});

test("a card that folds to a row and is shown again starts with its dropdown closed", async () => {
  const app = await start();
  await show(app, "itm_c1");
  await app.press("id:allow-menu:itm_c1");
  await app.waitFor("id:scope:itm_c1:session");
  // The first press outside only closes the menu (nsh's Menu takes it); the card then folds on the press that opens c2.
  await app.press("id:approval-show:itm_c2");
  if (app.count("id:approve:itm_c2") === 0) await app.press("id:approval-show:itm_c2");
  await app.waitFor("id:approval-queued:itm_c1");
  await show(app, "itm_c1");
  expect(app.count("id:scope:itm_c1:session")).toBe(0);
  expect(app.count("id:approve:itm_c1")).toBe(1);
});

test("the dropdown is off while the card holds its controls after a rewrite", async () => {
  const app = await start();
  await show(app, "itm_c5");
  expect(app.enabled("id:allow-menu:itm_c5")).toBe(true);
  await app.press("id:probe-new-bind");
  expect(app.enabled("id:allow-menu:itm_c5")).toBe(false);
  await expect(app.press("id:allow-menu:itm_c5")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.wait(2000);
  expect(app.enabled("id:allow-menu:itm_c5")).toBe(true);
});

test("from the keyboard the trigger opens the menu on its first item, Down moves to the next and Enter opens that confirmation", async () => {
  const app = await start();
  await focus(app, "itm_c12");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitFor("id:scope:itm_c12:session");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:remember:itm_c12");
  expect(app.texts()).toContain('将记住这一个精确操作：调用 berth.list_logs {"service":"relay"} · 范围：这台机器');
  expect(app.count("id:scope:itm_c12:machine")).toBe(0);
  expect(calls(app)).toEqual([]);
});
