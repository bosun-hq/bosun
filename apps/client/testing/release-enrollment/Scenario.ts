import { expect, open, test } from "nsh/test";

export function enrollmentScenario(endpoint: string, control: string, email: string, cookieProbe: string) {
  // NSH closes the native host at the end of each test. The next test
  // opens the same app on the same simulator, with a new app process.
  for (const cookiePhase of ["seed", "relaunch"]) {
    test(`Apple account cookies: ${cookiePhase}`, async () => {
      const app = await open("./App.tsx", { network: "live", host: { params: { cookieProbe, cookiePhase } } });
      await app.waitFor("id:release-enrollment-result", { timeout: 20_000 });
      expect(app.texts()).toContain("Passed");
    });
  }
  test("first device, added device, login methods and account replacement over the local relay", async () => {
    const app = await open("./App.tsx", { network: "live", host: { params: { endpoint, control, email } } });
    await app.waitFor("id:release-enrollment-result", { timeout: 35_000 });
    expect(app.texts()).toContain("Passed");
  });
}
