import { expect, open, test } from "nsh/test";

test("Linux native primary app opens the standard enrollment flow", async () => {
  const app = await open("../App.tsx", { width: 1200, height: 800 });
  // The disposable Linux profile has no local helper. Enter the workspace
  // through the first-run setup before opening the regular sign-in dialog.
  await app.waitFor("id:onboarding-skip-local", { timeout: 20_000 });
  expect(app.shows("id:onboarding-setup")).toBe(true);
  await app.press("id:onboarding-skip-local");
  await app.waitFor("id:sidebar-sign-in", { timeout: 20_000 });
  await app.press("id:sidebar-sign-in");
  await app.waitFor("id:enrollment-email", { timeout: 20_000 });
  expect(app.shows("id:sign-in-dialog")).toBe(true);
  expect(app.shows("id:enrollment-gate")).toBe(true);
});

test("Linux native primary host uses Secret Service, SQLCipher and freedesktop notifications", async () => {
  const app = await open("./NativeProbe.tsx", { width: 1000, height: 700 });
  await app.waitFor("id:linux-native-complete", { timeout: 20_000 });
  expect(app.texts().join(" ")).toContain("secret-service");
});

test("Linux native fallback host opens the encrypted file and SQLCipher", async () => {
  const app = await open("./NativeProbe.tsx", { width: 1000, height: 700 });
  await app.waitFor("id:linux-native-complete", { timeout: 20_000 });
  expect(app.texts().join(" ")).toContain("encrypted-file");
});
