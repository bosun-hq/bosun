// Synthetic enrollment only. Run with --target macos; headless draws no screenshots.
import { expect, open, test, type App } from "nsh/test";

type Scenario = { name: string; width: number; height: number; colorScheme: "light" | "dark" };
const scenarios: Scenario[] = [
  { name: "", width: 1200, height: 800, colorScheme: "light" },
  { name: "-desktop-light", width: 1440, height: 900, colorScheme: "light" },
  { name: "-desktop-dark", width: 1440, height: 900, colorScheme: "dark" },
  { name: "-narrow-light", width: 390, height: 700, colorScheme: "light" },
  { name: "-narrow-dark", width: 390, height: 700, colorScheme: "dark" },
];
const start = (mode: string, scenario: Scenario) => open("./testing/EnrollmentTestApp.tsx", {
  platform: "macos", width: scenario.width, height: scenario.height,
  colorScheme: scenario.colorScheme, clock: {}, host: { params: { mode, empty: "1" } },
});
const capture = async (app: App, name: string, scenario: Scenario) => {
  await app.wait(300);
  // AppKit window/appearance animations use wall time even with the fixture's manual clock.
  await new Promise(resolve => setTimeout(resolve, 900));
  const bytes = await app.screenshot(`screenshots/onboarding-${name}${scenario.name}.png`);
  expect(bytes.length > 0).toBe(true);
};

for (const scenario of scenarios) {
  test(`board state 1: logo-only launch ${scenario.name}`, async () => {
    const app = await start("splash", scenario);
    await app.waitFor("id:enrollment-splash");
    expect(app.shows("id:sign-in-dialog")).toBe(false);
    await capture(app, "01-splash", scenario);
  });

  test(`board states 2-6: sign-in dialogs ${scenario.name}`, async () => {
    const app = await start("otp-replace", scenario);
    await app.waitFor("id:enrollment-email");
    await app.type("id:enrollment-email", "first@example.test");
    await capture(app, "02-email", scenario);
    await app.press("id:enrollment-submit-sign-in");
    await app.waitFor("id:enrollment-otp");
    await app.type("id:enrollment-otp", "482");
    await capture(app, "03-code", scenario);
    await app.clear("id:enrollment-otp");
    await app.type("id:enrollment-otp", "123456");
    await app.waitFor("id:recovery-code");
    await app.press("id:recovery-saved-checkbox");
    await capture(app, "04-recovery", scenario);
    await app.press("id:enrollment-saved");
    await app.type("id:recovery-group-3", "9PRA");
    await app.type("id:recovery-group-6", "T6");
    await app.hover("id:sign-in-dialog"); // the pointer must not rest on a button and tint its fill
    await capture(app, "05-confirm", scenario);
    await app.type("id:recovery-group-6", "WC");
    await app.press("id:enrollment-confirm-secret");
    await app.waitFor("id:new-thread-view");
    expect(app.shows("id:sign-in-dialog")).toBe(false);
    expect(app.shows("id:onboarding-ready")).toBe(false);
  });
}

// Run with --filter "local first run" on AppKit. The same synthetic local
// session and auth adapter are used by the headless interaction tests.
for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [1120, 760]) {
    test(`local first run, both steps ${colorScheme} ${width}`, async () => {
      const scenario = { name: `-${width}-${colorScheme}`, width, height: width > 860 ? 740 : 880, colorScheme };
      const app = await open("./testing/OnboardingApp.tsx", {
        platform: "macos", width, height: scenario.height, colorScheme, clock: {}, host: { params: { mode: "ready" } },
      });
      await app.waitFor("id:onboarding-ready");
      await capture(app, "runtimes", scenario);
      await app.press("id:onboarding-continue");
      await app.waitFor("id:enrollment-google");
      await capture(app, "optional-sync", scenario);
    });
  }
}
