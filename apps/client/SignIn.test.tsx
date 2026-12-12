// "How to sign in" and the statement about subscriptions and keys, on the fake source (testing/SignInApp.tsx):
//   nsh test SignIn.test.tsx
// The command table and the §5.12 terminal rules are pure and also covered by `bun test` (tests/client-sign-in and
// tests/client-terminal); this file checks the pages: what is drawn, what copying puts on the clipboard, that neither sheet
// has an input, and that the terminal shortcut opens one terminal and types nothing into it.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { RUNTIME_CREDENTIAL_STATEMENT, RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES } from "./src/data/sign-in-commands";

const desktop = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/SignInApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params }, clock: {} });
  await app.wait(500); // Let the scripted connection finish.
  await app.press("id:settings");
  await app.press("id:settings-nav:runtimes");
  await app.waitFor("id:settings-runtimes-page");
  return app;
};
const phone = async () => {
  const app = await open("./testing/SignInApp.tsx", { platform: "ios", width: 402, height: 874, host: { params: { phone: "1" } }, clock: {} });
  await app.waitFor("id:machine-runtimes");
  return app;
};
const calls = (app: App) => app.texts().find(text => text.startsWith("open ") || text === "input") ?? "";

test("only the runtime center states the credential policy for all machines", async () => {
  const app = await desktop();

  // The page of several machines says where each one's credentials are, not "this machine".
  expect(app.shows("id:settings-runtimes-statement")).toBe(true);
  expect(app.texts()).toContain(RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES);
  expect(app.texts()).not.toContain(RUNTIME_CREDENTIAL_STATEMENT);
  await app.press("id:settings-nav:machines");
  expect(app.shows("id:settings-runtimes-statement")).toBe(false);
});

test("the phone lists authenticated runtimes only and keeps the credential statement with the commands", async () => {
  const app = await phone();
  expect(app.shows("id:settings-runtime:mac-mini:codex")).toBe(false);
  expect(app.shows("id:settings-runtime:mac-mini:dsh")).toBe(false);
  expect(app.shows("id:machine-runtimes >> role:switch")).toBe(false);
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:runtime-detail:claude");
  expect(app.texts()).toContain(RUNTIME_CREDENTIAL_STATEMENT);
});

test("Claude Code and Codex rows offer their commands with copy buttons and no input", async () => {
  const app = await desktop();
  await app.press("id:settings-runtime:mac-mini:claude");
  expect(app.shows("id:sign-in-command:claude")).toBe(true);
  expect(app.shows("id:sign-in-command:/login")).toBe(true);
  await app.press("id:sign-in-copy:/login");
  expect(app.clipboard()).toBe("/login");
  await app.waitFor("id:sign-in-copy:/login >> text:已复制");
  await expect(app.type("id:sign-in-where", "x")).rejects.toThrow();


  await app.press("id:settings-runtime:mac-mini:codex");
  await app.waitFor("id:runtime-detail:codex");
  await app.press("id:sign-in-copy:codex login --device-auth");
  expect(app.clipboard()).toBe("codex login --device-auth");
  await expect(app.type("id:sign-in-where", "x")).rejects.toThrow();
});

test("the phone's runtime detail offers copy for a visible runtime, with no input and no terminal", async () => {
  const app = await phone();
  expect(app.shows("id:sign-in:dsh")).toBe(false);
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:runtime-detail:claude");
  await app.press("id:sign-in-copy:/login");
  expect(app.clipboard()).toBe("/login");
  expect(app.shows("id:sign-in-terminal")).toBe(false);
  await expect(app.type("id:sign-in-where", "x")).rejects.toThrow();
  await app.press("id:mobile-back");
  await app.waitFor("id:runtime-detail:claude", { state: "gone" });
});

test("no terminal is offered where the machine allows none", async () => {
  for (const terminal of ["none", "disabled"]) {
    const app = await desktop({ terminal });
    await app.press("id:settings-runtime:mac-mini:codex");
    await app.waitFor("id:runtime-detail:codex");
    expect(app.shows("id:sign-in-terminal")).toBe(false);
    app.dispose();
  }
});

test("the terminal shortcut closes settings, opens one terminal in the latest thread and types nothing", async () => {
  const app = await desktop();
  await app.press("id:settings-runtime:mac-mini:codex");
  await app.press("id:sign-in-terminal-open");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  await app.waitFor("id:terminal-tab:tab_1");
  expect(app.shows("id:settings-runtimes-page")).toBe(false);
  expect(app.shows("id:sign-in-sheet")).toBe(false);
  expect(app.count("id:terminal-tab:tab_2")).toBe(0);
  await app.wait(1000);
  expect(calls(app)).toBe("open t-pay mac-mini");
});

test("with two projects the shortcut asks which one", async () => {
  const app = await desktop({ projects: "2" });
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:sign-in-terminal");
  expect(app.shows("id:sign-in-terminal-open")).toBe(false);
  expect(app.shows("id:sign-in-terminal:prj_pay-gateway")).toBe(true);
  await app.press("id:sign-in-terminal:prj_berth");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  await app.wait(1000);
  expect(calls(app)).toBe("open t-berth mac-mini");
});
