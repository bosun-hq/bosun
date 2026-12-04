import { expect, open, test } from "nsh/test";

test("Linux native primary app opens the standard enrollment flow", async () => {
  console.log("Opening the standard enrollment app");
  const app = await open("../App.tsx", { width: 1200, height: 800 });
  console.log("Waiting for the sidebar sign-in button");
  await app.waitFor("id:sidebar-sign-in", { timeout: 20_000 });
  console.log("Pressing the sidebar sign-in button");
  await app.press("id:sidebar-sign-in");
  console.log("Waiting for the enrollment email field");
  await app.waitFor("id:enrollment-email", { timeout: 20_000 });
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
