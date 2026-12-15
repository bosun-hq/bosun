// Headless UI verification for P2.5:
// - Capability-driven placeholders (every advertised trigger opens a real non-empty menu under live-shaped source!)
// - `@` live file browsing, fuzzy search, directory drill-in, atomic `@rel/path` 1-Backspace deletion, recents boosting, denylist guard
// - `/` local commands (/model, /mode, /new, /stop, /terminal) + unknown `/code-review` passthrough
// - Enter selects menu item without sending; Esc dismisses keeping text; IME composition never triggers
// - NewThread (NO `@` in placeholder or menu, `/` works), Split pane composer, Mobile composer (NO `/terminal`), and Settings (no dead switches)
import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos", width: 1440, height: 900 } as const;
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;

test("desktop live-shaped project thread: @ files browse/search, atomic 1-Backspace, recents, Enter selects without sending, Esc keeps text", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");

  // Placeholder mentions @ and / (never $), and both open real non-empty menus.
  expect(app.shows("text:回复，@ 引用文件，/ 命令")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("$");

  // Typing inside email / identifier / inline code must NOT trigger @ menu.
  await app.type("id:composer", "user@example.com foo@bar `@src/store.ts` ");
  expect(app.shows("id:composer-menu")).toBe(false);
  await app.clear("id:composer");

  // Active IME composition must NOT trigger the menu.
  await app.compose("id:composer", "@");
  expect(app.shows("id:composer-menu")).toBe(false);
  await app.compose("id:composer", "");

  // Typing `@` calls live listFiles, strips denied `.env`, and opens directory/file menu.
  await app.type("id:composer", "请看 @");
  await app.waitFor("id:composer-menu");
  expect(app.texts()).toContain("listFiles:1");
  expect(app.shows("id:composer-menu-file:src")).toBe(true);
  expect(app.shows("id:composer-menu-file:README.md")).toBe(true);
  expect(app.shows("id:composer-menu-file:.env")).toBe(false);

  // Pressing Enter on highlighted directory `src` drills into `src/` without sending a message!
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-menu-dir-path");
  expect(app.value("id:composer")).toBe("请看 @src/");
  expect(app.shows("id:composer-menu-file:src/store.ts")).toBe(true);
  expect(app.shows("id:timeline >> text:/请看/")).toBe(false);

  // Down arrow moves from `src/ui` to `src/store.ts`; Enter accepts without sending!
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:composer-mention:src/store.ts");
  expect(app.value("id:composer")).toBe("请看 @src/store.ts ");
  expect(app.shows("id:composer-menu")).toBe(false);
  expect(app.shows("id:timeline >> text:/请看/")).toBe(false);

  // 1 Backspace deletes the entire atomic `@src/store.ts ` reference cleanly!
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.value("id:composer") === "请看 ");
  expect(app.shows("id:composer-mention:src/store.ts")).toBe(false);

  // Next `@` bubbles recently mentioned `src/store.ts` to the top; Esc closes while keeping typed text.
  await app.type("id:composer", "@");
  await app.waitFor("id:composer-menu-file:src/store.ts");
  expect(app.shows("id:composer-menu-file:src/store.ts >> text:最近")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:composer-menu", { state: "gone" });
  expect(app.value("id:composer")).toBe("请看 @");

  // Typing a non-matching query shows P4 honest empty state.
  await app.type("id:composer", "zzzz_not_found");
  await app.waitFor("id:composer-menu-empty");
  expect(app.shows("id:composer-menu-empty >> text:没有匹配的文件")).toBe(true);
});

test("desktop `/` local commands execute real actions and unknown `/code-review` passes straight through", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", { ...desktop, clock: {} });
  await app.waitFor("id:composer");

  // `/` opens real local commands (no fake demo skill!).
  await app.type("id:composer", "/");
  await app.waitFor("id:composer-menu-cmd:model");
  expect(app.shows("id:composer-menu-cmd:mode")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:new")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:stop")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:terminal")).toBe(true);
  // While idle, `/stop` is disabled with an honest explanation.
  expect(app.enabled("id:composer-menu-cmd:stop")).toBe(false);
  expect(app.shows("id:composer-menu-cmd:stop >> text:当前没有正在运行的任务")).toBe(true);

  // `/model` + Enter opens ModelPicker and clears draft without sending!
  await app.type("id:composer", "model");
  await app.waitFor("id:composer-menu-cmd:model");
  await app.keyboard.press("enter");
  await app.waitFor("id:model-picker");
  expect(app.value("id:composer")).toBe("");
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });

  // `/mode` + Enter opens ModePicker!
  await app.type("id:composer", "/mode");
  await app.waitFor("id:composer-menu-cmd:mode");
  await app.keyboard.press("enter");
  await app.waitFor("id:mode-option:auto_edit");
  expect(app.value("id:composer")).toBe("");
  await app.keyboard.press("escape");

  // `/terminal` + Enter toggles bottom terminal panel!
  await app.type("id:composer", "/term");
  await app.waitFor("id:composer-menu-cmd:terminal");
  await app.keyboard.press("enter");
  await app.waitFor("id:terminal-dock");
  expect(app.value("id:composer")).toBe("");

  // Unknown `/code-review` closes menu and Enter sends it straight through to the agent!
  await app.type("id:composer", "/code-review");
  expect(app.shows("id:composer-menu")).toBe(false);
  await app.submit("id:composer");
  await app.waitFor("id:timeline >> text:/code-review");

  // While the reply is streaming, `/stop` becomes enabled and interrupts the run!
  await app.waitFor("id:streaming");
  await app.type("id:composer", "/stop");
  await app.waitFor("id:composer-menu-cmd:stop");
  expect(app.enabled("id:composer-menu-cmd:stop")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(app.value("id:composer")).toBe("");

  // `/new` navigates to NewThread!
  await app.type("id:composer", "/new");
  await app.waitFor("id:composer-menu-cmd:new");
  await app.keyboard.press("enter");
  await app.waitFor("id:new-thread-view");
});

test("NewThread never mentions @ and supports `/` local commands cleanly", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-input");
  // Dismiss project picker dialog if open so input is reachable.
  if (app.shows("id:project-picker")) await app.keyboard.press("escape");
  await app.waitFor("id:new-thread-input");

  // Placeholder mentions `/` ONLY (no `@`, no `$`)!
  expect(app.shows("text:描述任务，/ 输入命令")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("@ 引用文件");
  expect(app.texts().join("\n")).not.toContain("$");

  // Typing `@` in NewThread does NOT open any file menu.
  await app.type("id:new-thread-input", "@src");
  expect(app.shows("id:new-thread-menu")).toBe(false);
  await app.clear("id:new-thread-input");

  // Typing `/` opens `/model`, and Enter opens ModelPicker without sending!
  await app.type("id:new-thread-input", "/");
  await app.waitFor("id:new-thread-menu-cmd:model");
  expect(app.shows("id:new-thread-menu-cmd:terminal")).toBe(false);
  expect(app.shows("id:new-thread-menu-cmd:stop")).toBe(false);
  await app.keyboard.press("enter");
  await app.waitFor("id:model-picker");
  expect(app.value("id:new-thread-input")).toBe("");
});

test("scratch thread omits @ from placeholder and does not open @ menu", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", { ...desktop, host: { params: { scratch: "1" } } });
  await app.waitFor("id:composer");
  expect(app.shows("text:回复，/ 命令")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("@ 引用文件");
  await app.type("id:composer", "@src");
  expect(app.shows("id:composer-menu")).toBe(false);
});

test("P4 loading (>300ms skeleton) and error + retry states for @ file listing", async () => {
  const slow = await open("./testing/ComposerMenuApp.tsx", { ...desktop, clock: {}, host: { params: { files: "slow" } } });
  await slow.waitFor("id:composer");
  await slow.type("id:composer", "@");
  // Quiet during the first 300ms (no flash, and global keymap is NOT bound yet).
  expect(slow.shows("id:composer-menu-loading")).toBe(false);
  await slow.keyboard.press("escape");
  await slow.clock!.runFor(350);
  await slow.waitFor("id:composer-menu-loading");
  expect(slow.shows("id:composer-menu-loading >> text:正在读取文件…")).toBe(true);
  await slow.clock!.runFor(200);
  await slow.waitFor("id:composer-menu-file:README.md");

  const denied = await open("./testing/ComposerMenuApp.tsx", { ...desktop, host: { params: { files: "denied" } } });
  await denied.waitFor("id:composer");
  await denied.type("id:composer", "@");
  await denied.waitFor("id:composer-menu-error");
  expect(denied.shows("id:composer-menu-error >> text:没有权限读取该项目的文件列表")).toBe(true);
  await denied.press("id:composer-menu-retry");
  await denied.waitFor("id:composer-menu-file:README.md");
});

test("split pane composer supports live @ files and `/` local commands", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:subtask-row:berth-st1");
  await app.press("id:subtask-row:berth-st1");
  const right = "id:split-composer >> id:composer";
  await app.waitFor(right);

  await app.type(right, "@README");
  await app.waitFor("id:split-composer-menu-file:README.md");
  await app.press("id:split-composer-menu-file:README.md");
  expect(app.value(right)).toBe("@README.md ");
  await app.clear(right);

  await app.type(right, "/");
  await app.waitFor("id:split-composer-menu-cmd:terminal");
  expect(app.shows("id:split-composer-menu-cmd:new")).toBe(true);
});

test("mobile iPhone composer supports @ files and `/` commands without /terminal", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", phone);
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:composer");

  // `@` opens file menu on iPhone and inserts `@README.md `.
  await app.type("id:composer", "@READ");
  await app.waitFor("id:composer-menu-file:README.md");
  await app.press("id:composer-menu-file:README.md");
  expect(app.value("id:composer")).toBe("@README.md ");
  await app.clear("id:composer");

  // `/` opens local commands on iPhone and hides desktop-only `/terminal`.
  await app.type("id:composer", "/");
  await app.waitFor("id:composer-menu-cmd:model");
  expect(app.shows("id:composer-menu-cmd:mode")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:new")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:stop")).toBe(true);
  expect(app.shows("id:composer-menu-cmd:terminal")).toBe(false);

  // Pressing `/model` opens the mobile model sheet.
  await app.press("id:composer-menu-cmd:model");
  await app.waitFor("id:model-level-one");
  expect(app.value("id:composer")).toBe("");
});

test("Settings -> 通用与外观 removes richInput and showSkills on desktop", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  await app.press("id:settings");
  await app.waitFor("id:settings-chat-page");
  expect(app.shows("id:chat-setting:richInput")).toBe(false);
  expect(app.shows("id:chat-setting:showSkills")).toBe(false);
  const body = app.texts().join("\n");
  expect(body).not.toContain("富文本输入框");
  expect(body).not.toContain("技能");
});

test("R5-H2: thread switch dismisses popup without auto-opening on unfocused saved drafts, and ThreadFind covers menu", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");

  // Type `@READ` so popup opens on t-pay
  await app.type("id:composer", "@READ");
  await app.waitFor("id:composer-menu-file:README.md");

  // Opening ThreadFind (⌘F) immediately hides/covers the composer menu
  await app.keyboard.press("mod+f");
  await app.waitFor("id:composer-menu", { state: "gone" });
  await app.keyboard.press("mod+f");

  // Switch to another thread and back to t-pay (which has saved draft `@READ`):
  // popup MUST NOT auto-open while composer is unfocused!
  await app.press("id:thread:t-berth");
  await app.waitFor("id:composer");
  expect(app.shows("id:composer-menu")).toBe(false);
  await app.press("id:thread:t-pay");
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe("@READ");
  expect(app.shows("id:composer-menu")).toBe(false);
});

test("R5-H3: command_enter mod+enter routes through menu, and plain Enter inserts newline when @zzz has 0 matches", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");

  // Enable command_enter shortcut in Settings -> 通用与外观
  await app.press("id:settings");
  await app.press("id:settings-nav:general");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:chat-settings-close");
  await app.waitFor("id:composer");

  // `@READ` + ⌘↵ selects `@README.md ` without sending!
  await app.type("id:composer", "@READ");
  await app.waitFor("id:composer-menu-file:README.md");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:composer-mention:README.md");
  expect(app.value("id:composer")).toBe("@README.md ");
  expect(app.shows("id:timeline >> text:/@READ/")).toBe(false);
  await app.clear("id:composer");

  // `@zzz` (0 matches): ⌘↵ is blocked (does NOT send), while plain Enter inserts a newline!
  await app.type("id:composer", "@zzz");
  await app.waitFor("id:composer-menu-empty");
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:timeline >> text:/@zzz/")).toBe(false);
  await app.submit("id:composer");
  await app.waitUntil(() => app.value("id:composer") === "@zzz\n");
  expect(app.shows("id:composer-menu")).toBe(false);

  // NewThread: `/mod` + ⌘↵ opens ModelPicker instead of submitting!
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-input");
  if (app.shows("id:project-picker")) await app.keyboard.press("escape");
  await app.type("id:new-thread-input", "/mod");
  await app.waitFor("id:new-thread-menu-cmd:model");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:model-picker");
  expect(app.value("id:new-thread-input")).toBe("");
});

test("NewThread: Return accepts a matching command without sending", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-input");
  if (app.shows("id:project-picker")) await app.keyboard.press("escape");
  await app.type("id:new-thread-input", "/mod");
  await app.waitFor("id:new-thread-menu-cmd:model");
  await app.keyboard.press("enter");
  await app.waitFor("id:model-picker");
  expect(app.value("id:new-thread-input")).toBe("");
  expect(app.shows("id:new-thread-view")).toBe(true);
});

test("NewThread: Return breaks the line in command-Enter mode", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  // With ⌘↵ chosen, Return breaks the line and nothing is sent.
  await app.press("id:settings");
  await app.press("id:settings-nav:general");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:chat-settings-close");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-input");
  if (app.shows("id:project-picker")) await app.keyboard.press("escape");
  await app.clear("id:new-thread-input");
  await app.type("id:new-thread-input", "draft");
  await app.submit("id:new-thread-input");
  await app.waitUntil(() => app.value("id:new-thread-input") === "draft\n");
  expect(app.shows("id:new-thread-view")).toBe(true);
});

test("R5-H3 mobile: mod+enter selects open @ menu item instead of sending", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", phone);
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:composer");

  await app.type("id:composer", "@READ");
  await app.waitFor("id:composer-menu-file:README.md");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:composer-mention:README.md");
  expect(app.value("id:composer")).toBe("@README.md ");
  expect(app.shows("id:timeline >> text:/@READ/")).toBe(false);
});

test("R5-H4: submitting after a dangling IME composition resets menu and global composing state", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  await app.type("id:composer", "先发一条");
  await app.compose("id:composer", "ni");
  // Click Send button while composition never fired composing:false
  await app.press("id:send");
  await app.waitUntil(() => app.value("id:composer") === "");
  // Menu must work immediately afterwards (not stuck in composing=true!)
  await app.type("id:composer", "/");
  await app.waitFor("id:composer-menu-cmd:model");
  await app.clear("id:composer");

  // Desktop native onSubmit (which only arrives when !hasMarkedText) clears stale IME state and sends,
  // and subsequent mod+enter also works because global imeComposing was cleared.
  await app.type("id:composer", "回车直发");
  await app.compose("id:composer", "huiche");
  await app.submit("id:composer");
  await app.waitUntil(() => app.value("id:composer") === "");
  await app.waitFor("id:timeline >> text:回车直发");

  await app.type("id:composer", "命令回车发送");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => app.value("id:composer") === "");
  await app.waitFor("id:timeline >> text:命令回车发送");
});

test("R5-H5: directory drill-in works for directory names containing spaces", async () => {
  const app = await open("./testing/ComposerMenuApp.tsx", desktop);
  await app.waitFor("id:composer");
  await app.type("id:composer", "看下 @My");
  await app.waitFor("id:composer-menu-file:My Folder");
  await app.press("id:composer-menu-file:My Folder");
  await app.waitFor("id:composer-menu-dir-path");
  expect(app.value("id:composer")).toBe("看下 @My Folder/");
  await app.waitFor("id:composer-menu-file:My Folder/notes.md");
  await app.press("id:composer-menu-file:My Folder/notes.md");
  await app.waitFor("id:composer-mention:My Folder/notes.md");
  expect(app.value("id:composer")).toBe("看下 @My Folder/notes.md ");
});

test("R5-H6: online retryable error never storms listFiles on keystrokes, and offline->online auto-retries once", async () => {
  const denied = await open("./testing/ComposerMenuApp.tsx", { ...desktop, host: { params: { files: "denied" } } });
  await denied.waitFor("id:composer");
  await denied.type("id:composer", "@");
  await denied.waitFor("id:composer-menu-error");
  expect(denied.texts()).toContain("listFiles:1");
  // Typing additional query characters must NOT re-fire listFiles!
  await denied.type("id:composer", "read");
  await denied.wait(50);
  expect(denied.texts()).toContain("listFiles:1");
  await denied.press("id:composer-menu-retry");
  await denied.waitFor("id:composer-menu-file:README.md");
  expect(denied.texts()).toContain("listFiles:2");

  const offline = await open("./testing/ComposerMenuApp.tsx", { ...desktop, clock: {}, host: { params: { offline: "1" } } });
  await offline.waitFor("id:composer");
  await offline.type("id:composer", "@");
  await offline.waitFor("id:composer-menu-error");
  expect(offline.texts()).toContain("listFiles:1");
  // Machine coming back online while popup is open triggers exactly one auto-retry!
  await offline.clock!.runFor(450);
  await offline.waitFor("id:composer-menu-file:README.md");
  expect(offline.texts()).toContain("listFiles:2");
});

test("R5-M3 & R5-M5: truncated directory shows subtree loading/error+retry instead of empty, and keyboard navigation reaches items past row 8", async () => {
  const slowSub = await open("./testing/ComposerMenuApp.tsx", { ...desktop, clock: {}, host: { params: { files: "subtree-slow" } } });
  await slowSub.waitFor("id:composer");
  await slowSub.type("id:composer", "@packages");
  await slowSub.waitFor("id:composer-menu-file:packages");
  await slowSub.press("id:composer-menu-file:packages");
  await slowSub.waitFor("id:composer-menu-subtree-loading");
  expect(slowSub.shows("id:composer-menu-empty")).toBe(false);
  await slowSub.clock!.runFor(450);
  await slowSub.waitFor("id:composer-menu-file:packages/protocol.ts");

  const deniedSub = await open("./testing/ComposerMenuApp.tsx", { ...desktop, host: { params: { files: "subtree-denied" } } });
  await deniedSub.waitFor("id:composer");
  await deniedSub.type("id:composer", "@packages");
  await deniedSub.waitFor("id:composer-menu-file:packages");
  await deniedSub.press("id:composer-menu-file:packages");
  await deniedSub.waitFor("id:composer-menu-subtree-error");
  expect(deniedSub.shows("id:composer-menu-empty")).toBe(false);
  await deniedSub.press("id:composer-menu-subtree-retry");
  await deniedSub.waitFor("id:composer-menu-file:packages/protocol.ts");

  // R5-M5: keyboard navigation through >8 items scrolls highlighted item into view and accepts it cleanly.
  const many = await open("./testing/ComposerMenuApp.tsx", { ...desktop, host: { params: { files: "many" } } });
  await many.waitFor("id:composer");
  await many.type("id:composer", "@");
  await many.waitFor("id:composer-menu-file:file-01.ts");
  for (let i = 0; i < 9; i++) await many.keyboard.press("down");
  await many.keyboard.press("enter");
  await many.waitFor("id:composer-mention:file-10.ts");
  expect(many.value("id:composer")).toBe("@file-10.ts ");
});
