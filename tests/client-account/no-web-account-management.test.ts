// Account management is in the app, never on a web page (the user's decision for the 管理登录方式 page, #302). This scans the client's
// sources so the old way cannot come back quietly: the `loginMethodsUrl` helper, a link to the relay's /admin or /admin/sign-in, and any
// code that opens a web page from the account modules. Runtime half: tests/integration/client-login-methods-wiring.test.ts records every
// request the production port makes against a real account service and fails on /admin.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { accountDetails } from "../../apps/client/src/enrollment/account";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";

const root = join(import.meta.dir, "../../apps/client");
const skipped = /(^|\/)(node_modules|\.nsh|target|screenshots|android|ext|ios-widget)\//;

async function sources() {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: root })) {
    if (skipped.test(path)) continue;
    files.push({ path, text: await Bun.file(join(root, path)).text() });
  }
  // A scan that found nothing would pass for the wrong reason.
  expect(files.length).toBeGreaterThan(200);
  return files;
}

/**
 * Where a web page is opened from, and why that is not account management: pull-request and issue links on GitHub, file and preview links
 * the person clicked, the secret card's own link, the external editor. Each is a link to somewhere the person chose, never the relay.
 */
const allowedOpeners: Record<string, string> = {
  "src/editors.ts": "opens the person's chosen external editor",
  "src/ui/web-url.ts": "the one validated opener of web links (http/https only)",
  "src/oauth-browser.ts": "the GitHub or Google consent page of sign-in, only through the account service's /v0/auth/oauth/start",
  "src/ui/RuntimeUpdate.tsx": "a runtime vendor's install and update documentation, from the client's own table",
  "src/ui/links.ts": "links in thread text the person clicked",
  "src/ui/PullRequests.tsx": "pull-request links on GitHub",
  "src/ui/ArtifactPanel.tsx": "links in a previewed artifact",
  "src/ui/ArtifactPublish.tsx": "the address of a site the person just published",
  "src/ui/FilePanel.tsx": "links in a previewed file",
  "src/ui/SplitPane.tsx": "links in a split-pane message",
  "src/ui/cards/SecretCard.tsx": "the link a machine's secret card asks the person to open",
  "src/ui/mobile/cards/SecretCard.tsx": "the link a machine's secret card asks the person to open",
  "src/ui/pr-panel/PrPanel.tsx": "GitHub pull-request and check links",
  "src/ui/pr-panel/Summary.tsx": "GitHub pull-request link",
  "src/ui/pr-panel/views/IssueView.tsx": "GitHub issue link",
  "src/ui/pr-panel/views/ChecksView.tsx": "GitHub check links",
  "src/ui/pr-panel/views/CodeView.tsx": "GitHub code links",
  "src/ui/mobile/GitHubScreen.tsx": "the GitHub link of a pull request",
  "src/ui/mobile/GitHubSections.tsx": "GitHub links in the phone's pull-request sheet",
  "Links.test.tsx": "tests of the link opener",
  "MobileGitHub.test.tsx": "tests of the GitHub link",
};

const opener = /\b(openUrl|openExternalLink|openExternalLinkInApp)\b/;

test("the web page for sign-in methods is gone: no helper, no /admin link, in any client source or test", async () => {
  for (const { path, text } of await sources()) {
    expect(text.includes("loginMethodsUrl"), `${path} mentions loginMethodsUrl`).toBe(false);
    expect(/\/admin(\b|\/)/.test(text), `${path} links to /admin`).toBe(false);
    expect(/admin\/sign-in/.test(text), `${path} links to /admin/sign-in`).toBe(false);
  }
});

test("only the allowed places open web pages, and none of them is an account module", async () => {
  const using = (await sources()).filter(({ text }) => opener.test(text)).map(({ path }) => path).sort();
  expect(using).toEqual(Object.keys(allowedOpeners).sort());
  // Account management lives in these; none may open a web page or import a web opener.
  const account = /^(src\/enrollment\/|src\/ui\/enrollment\/|src\/ui\/settings\/|src\/ui\/mobile\/account\/|src\/ui\/mobile\/settings\/|EnrollmentDesktop\.tsx|MobileEnrollment\.tsx|testing\/Enrollment|testing\/Settings|testing\/LoginShell|testing\/LoginMethods|testing\/MobileSettings|testing\/MobileAccount)/;
  for (const path of using) expect(account.test(path), `${path} is an account module that opens web pages`).toBe(false);
  for (const { path, text } of await sources()) {
    if (!account.test(path)) continue;
    expect(/from "(\.\.?\/)+(ui\/)?(web-url|links)"/.test(text), `${path} imports a web opener`).toBe(false);
    expect(/\bwindow\.open\b|\blocation\.(href|assign)\b/.test(text), `${path} navigates the browser`).toBe(false);
  }
});

test("the iPhone's account sources are scanned too, and the phone's 管理登录方式 opens no web page", async () => {
  const files = await sources();
  const phone = files.filter(({ path }) => /^src\/ui\/mobile\/(account|settings)\//.test(path) || path === "src/ui/mobile/SettingsScreen.tsx");
  // The scan must really cover the phone's account and settings pages and the new 登录方式 page.
  for (const path of ["src/ui/mobile/settings/LoginMethodsScreen.tsx", "src/ui/mobile/settings/AccountPage.tsx", "src/ui/mobile/account/MobileVerified.tsx", "src/ui/settings/account-host.ts"]) {
    expect(files.some(file => file.path === path), `${path} is not scanned`).toBe(true);
  }
  for (const { path, text } of phone) {
    expect(opener.test(text), `${path} opens a web page`).toBe(false);
    expect(text.includes("loginMethodsUrl") || /\/admin(\b|\/)/.test(text), `${path} links to the web`).toBe(false);
  }
});

test("the account details and the relay carry no web address for sign-in methods", async () => {
  const stored = JSON.stringify({ account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", labels: {} });
  const details = await accountDetails({
    identity: { account: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", roster: () => [], onChange: () => () => {}, securityCode: () => undefined } as never,
    relay: "wss://relay.example.test/ws", storage: { async getSetting() { return stored; }, async setSetting() {} },
    async removeDevice() { throw new Error("unused"); }, async signOut() {},
  });
  expect(Object.keys(details)).not.toContain("loginMethodsUrl");
  const relay = provisioningRelay("wss://relay.example.test/ws");
  expect(Object.keys(relay)).not.toContain("loginMethodsUrl");
  expect(JSON.stringify(details)).not.toContain("/admin");
});

test("native account HTTP endpoints are reached through the shared account transport", async () => {
  const endpoint = /["'`]\/(?:api\/auth\/|v0\/(?:accounts\b|account\/login-methods\b|recovery\/rotate\b|join-announcements\b))/;
  const owners = (await sources()).filter(({ path, text }) =>
    !path.startsWith("testing/") && !/\.test\.tsx?$/.test(path) && endpoint.test(text)).sort((a, b) => a.path.localeCompare(b.path));
  expect(owners.map(({ path }) => path)).toEqual([
    "src/enrollment/native-login-methods.ts",
    "src/enrollment/provisioning-relay.ts",
  ]);
  for (const { path, text } of owners) {
    expect(text, path).toMatch(/\brequestNativeAccount\s*\(/);
    expect(text, path).not.toMatch(/\b(?:fetch|rawRequest)\s*\(/);
  }
  expect(owners[0]?.text).not.toMatch(/\bsend\s*\(/);
});
