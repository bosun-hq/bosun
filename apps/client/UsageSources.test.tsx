import { expect, open, test } from "nsh/test";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/UsageSourcesTestApp.tsx", { platform: "macos", width: 1260, height: 940, host: { params } });

test("relay used and limit preserve dollar precision alongside its balance", async () => {
  const app = await launch({ money: "1" });
  await app.waitFor("id:usage-source-add");
  expect(app.texts().join(" ")).toContain("余额 $42.80 · 已用 $17.20 · 上限 $20.00");
  app.dispose();
});

test("the usage page persists chart style independently of conversation reset and links to usage", async () => {
  const app = await launch();
  await app.waitFor("id:usage-source-add");
  expect(app.shows("id:usage-source-url")).toBe(false);
  expect(app.shows("text:Claude Code")).toBe(true);
  expect(app.shows("text:Codex")).toBe(false);
  expect(app.texts().join(" ")).toContain("余额 $42.80 · Tokens 72.5k · 2 分钟前刷新");
  for (const style of ["stacked", "swimlanes", "cumulative_matrix"]) {
    await app.press(`id:usage-chart-style:${style}`);
    await app.waitFor(`text:${style}`);
  }
  await app.press("id:settings-nav:chat");
  await app.press("id:settings-reset");
  await app.wait(100);
  expect(app.shows("text:cumulative_matrix")).toBe(true);
  await app.press("id:settings-nav:usage-sources");
  await app.press("id:settings-open-usage");
  await app.waitFor("text:usage");
});

test("single-machine settings have no machine switch on sources or runtimes", async () => {
  const app = await launch();
  await app.waitFor("id:usage-source-add");
  expect(app.shows("id:usage-source-machine")).toBe(false);
  await app.press("id:settings-nav:runtimes");
  await app.waitFor("id:settings-runtime:mac-mini:claude");
  expect(app.shows("id:runtime-machine")).toBe(false);
});

test("the relay dialog has three default fields and sends the full endpoint with a masked key", async () => {
  const app = await launch();
  await app.waitFor("id:usage-source-add");
  await app.press("id:usage-source-add");
  await app.waitFor("id:usage-source-dialog");
  for (const id of ["url", "runtime", "key"]) expect(app.shows(`id:usage-source-${id}`)).toBe(true);
  for (const id of ["header", "field:balance", "field:used"]) expect(app.shows(`id:usage-source-${id}`)).toBe(false);
  expect(app.enabled("id:usage-source-save")).toBe(false);
  await app.type("id:usage-source-url", "https://relay.test/v1/balance");
  await app.type("id:usage-source-key", "sample");
  await app.press("id:usage-source-runtime");
  expect(app.shows("id:usage-source-runtime:codex")).toBe(false);
  await app.press("id:usage-source-runtime:claude");
  await app.press("id:usage-source-save");
  await app.waitFor("id:usage-source-dialog", {state: "gone"});
  expect(app.texts()).toContain(JSON.stringify({ machine: "mac-mini", bearer: true, url: "https://relay.test/v1/balance",
    header: "Authorization", runtime: "claude", fields: { balance: "balance" } }));
});

test("HTTP JSON mapping is optional, kept while switching tabs, and Escape protects unsaved fields", async () => {
  const app = await launch();
  await app.waitFor("id:usage-source-add");
  await app.press("id:usage-source-add");
  await app.press("id:usage-source-kind:http");
  await app.press("id:usage-source-advanced");
  await app.type("id:usage-source-field:tokens", "data.tokens");
  await app.type("id:usage-source-url", "https://usage.test/summary");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  await app.press("id:usage-source-kind:relay");
  await app.press("id:usage-source-kind:http");
  expect(app.value("id:usage-source-field:tokens")).toBe("data.tokens");
  await app.press("id:usage-source-save");
  await app.waitFor("id:usage-source-dialog", {state: "gone"});
  expect(app.texts()).toContain(JSON.stringify({ machine: "mac-mini", bearer: false, url: "https://usage.test/summary",
    header: "Authorization", runtime: "all", fields: { used: "used", limit: "limit", tokens: "data.tokens" } }));
});

test("refresh and removal target the chosen machine and removal requires confirmation", async () => {
  const app = await launch();
  await app.waitFor("id:usage-source-refresh:existing");
  await app.press("id:usage-source-refresh:existing");
  await app.waitFor("text:refresh:mac-mini:existing");
  await app.press("id:usage-source-remove:existing");
  await app.press("id:usage-source-remove-cancel");
  await app.waitFor("id:usage-source-remove-dialog", { state: "gone", timeout: 250 });
  expect(app.shows("id:usage-source:existing")).toBe(true);
  await app.press("id:usage-source-remove:existing");
  await app.press("id:usage-source-remove-confirm");
  await app.waitFor("text:remove:mac-mini:existing");
  await app.waitFor("id:usage-source:existing", {state: "gone"});
});

test("older and offline machines keep reports without offering unsupported actions", async () => {
  const legacy = await launch({legacy: "1"});
  await legacy.waitFor("id:usage-source:existing");
  expect(legacy.shows("id:usage-source-refresh:existing")).toBe(false);
  expect(legacy.shows("id:usage-source-remove:existing")).toBe(false);
  const offline = await launch({offline: "1"});
  await offline.waitFor("id:usage-source:existing");
  expect(offline.enabled("id:usage-source-add")).toBe(false);
  expect(offline.enabled("id:usage-source-refresh:existing")).toBe(false);
  expect(offline.enabled("id:usage-source-remove:existing")).toBe(false);
});
