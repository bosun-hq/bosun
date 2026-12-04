// Opening a long thread shows its end (the newest messages), not its start.
//   nsh test OpensAtEnd.test.tsx            (also run with --target macos: the bug showed there)
import { expect, open, test } from "nsh/test";

test("the 5,000-message thread opens at its newest message", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-long");
  await app.waitFor("id:row:h4999", { timeout: 30_000 });
  await app.wait(1_000);
  expect(app.shows("id:row:h4999")).toBe(true);
  expect(app.shows("id:row:h0")).toBe(false);
}, 120_000);
