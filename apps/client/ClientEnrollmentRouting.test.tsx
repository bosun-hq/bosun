import { expect, open, test } from "nsh/test";

test("the iPhone app uses the mobile enrollment gate", async () => {
  const app = await open("./testing/ClientEnrollmentRoutingApp.tsx", { platform: "ios", width: 402, height: 874 });
  await app.waitFor("id:mobile-account-gate");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
});

test("the Mac app keeps its desktop enrollment gate", async () => {
  const app = await open("./testing/ClientEnrollmentRoutingApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:enrollment-gate");
  expect(app.shows("id:mobile-account-gate")).toBe(false);
});
