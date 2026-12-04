import { expect, open, test } from "nsh/test";

test("changes composer preferences and returns to the same thread and unsent draft", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:composer");
  await app.waitFor("text:端到端加密");
  await app.type("id:composer", "saved draft");
  await app.press("id:settings");
  await app.waitFor("id:chat-settings");
  expect(app.shows("id:statusbar")).toBe(false);

  await app.press("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:chat-settings-close");
  expect(app.shows("id:composer-format")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("⌘↵ 发送 · ↵ 换行");
  expect(app.shows("id:composer-hint")).toBe(false);
  await app.submit("id:composer");
  expect(app.shows("id:timeline >> text:saved draft")).toBe(false);
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:timeline >> text:saved draft");
});

test("queues by default while streaming and keeps steer on the alternate shortcut", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.press("id:settings");
  await app.press("id:chat-setting:duringRun");
  await app.press("id:chat-setting:duringRun:queue");
  await app.press("id:chat-settings-close");

  await app.type("id:composer", "Start a turn");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.type("id:composer", "Queued on Return");
  // While a turn runs the send button says what it does (the hint line is gone).
  expect(app.shows("label:排队发送")).toBe(true);
  await app.submit("id:composer");
  await app.waitFor("id:queued >> text:Queued on Return");
  await app.type("id:composer", "Steered on Command Return");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:timeline >> text:/Steered on Command Return/");
  expect(app.shows("id:queued >> text:Queued on Return")).toBe(true);
});

test("hides tool calls in focus mode without hiding the approval card and passes unknown / commands through", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:tools:pay-t1");
  await app.type("id:composer", "/review");

  await app.press("id:settings");
  expect(app.shows("id:chat-setting:showSkills")).toBe(false);
  expect(app.shows("id:chat-setting:richInput")).toBe(false);
  await app.scroll("id:chat-settings-scroll", 340);
  await app.press("id:chat-setting:showToolCalls");
  await app.press("id:chat-setting:showToolCalls:focus");
  await app.press("id:chat-settings-close");

  expect(app.shows("id:tools:pay-t1")).toBe(false);
  expect(app.shows("id:approve:pay-st1")).toBe(true);
  await app.submit("id:composer");
  await app.waitFor("id:timeline >> text:/review");
});
test("answer hotkeys cannot send to a hidden thread from Chat Settings", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.press("id:thread:t-release");
  await app.waitFor("id:question:rel-q2");
  await app.press("id:settings");
  await app.waitFor("id:chat-settings");
  for (let n = 0; n < 3; n++) {
    await app.keyboard.press("1");
    await app.keyboard.press("enter");
  }
  await app.press("id:chat-settings-close");
  expect(app.shows("id:question:rel-q2 >> text:已回答")).toBe(false);
  for (let n = 0; n < 3; n++) {
    await app.keyboard.press("1");
    // The final question's decision guard must let the keyboard submit again after returning to chat.
    await app.waitUntil(() => app.enabled("id:submit:rel-q2"));
    await app.keyboard.press("enter");
  }
  await app.waitFor("id:question:rel-q2 >> text:已回答");
});

test("command-Return sends from the writable split when the main history is read-only", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  await app.press("id:settings");
  await app.press("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:chat-settings-close");
  await app.press("id:thread:t-long");
  await app.waitFor("id:imported-history");
  await app.press("id:status-waiting");
  const right = "id:split-composer >> id:composer";
  await app.waitFor(right);
  expect(app.shows("id:composer-dock")).toBe(false);
  await app.type(right, "right-only split message");
  await app.keyboard.press("mod+enter");
  expect(app.value(right)).toBe("");
});

test("Settings states the send keys for the chosen option, and the default-behaviour line names the other key", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("text:端到端加密");
  // The composer carries no hint line.
  expect(app.texts().join("\n")).not.toContain("↵ 发送 · ⇧↵ 换行");
  await app.press("id:settings");
  await app.waitFor("id:chat-settings");
  expect(app.shows("text:↵ 发送，⇧↵ 换行")).toBe(true);
  expect(app.texts().join("\n")).toContain("按 ⌘↵ 对单条消息用另一种。");
  await app.press("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  expect(app.shows("text:⌘↵ 发送，↵ 换行")).toBe(true);
  expect(app.texts().join("\n")).toContain("按 ⇧⌘↵ 对单条消息用另一种。");
});
