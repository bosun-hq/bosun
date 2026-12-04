// The raw-parameters block: one text a line with its indentation, and past 400 lines the first 400, a count of the rest and a
// control that copies the WHOLE request. Headless: `nsh test RawLines.test.tsx`.
import { expect, open, test } from "nsh/test";
import { LONG, SHORT } from "./testing/rawLinesFixture";

const start = () => open("./testing/RawLinesApp.tsx", { platform: "macos", width: 900, height: 9000, clock: {} });

test("a short request is one text a line, leading spaces kept, and has no copy control", async () => {
  const app = await start();
  await app.waitFor("id:short");
  expect(app.count("role:group[原始参数] >> text:/./")).toBe(SHORT.split("\n").length);
  expect(app.texts()).toContain('  "tool": "deploy",');
  expect(app.shows("id:short:copy")).toBe(false);
});

test("a long request shows its first 400 lines, says how many are left, and copies all of it", async () => {
  const app = await start();
  await app.waitFor("id:long");
  expect(app.count("role:group[长请求] >> text:/\"line\\d+\"/")).toBe(400);
  expect(app.shows("role:group[长请求] >> text:\"line399\": 399")).toBe(true);
  expect(app.shows("role:group[长请求] >> text:\"line400\": 400")).toBe(false);
  expect(app.shows("role:group[长请求] >> role:button[还有 50 行，复制全部]")).toBe(true);
  expect(app.clipboard()).toBeNull();
  await app.press("id:long:copy");
  // The whole text: every line, the indentation and the carriage returns as they were sent.
  expect(app.clipboard()).toBe(LONG);
  expect(app.clipboard()!.split("\r\n")).toHaveLength(450);
  expect(app.clipboard()!.startsWith('"line0": 0\r\n  "line1": 1\r\n    "line2": 2\r\n')).toBe(true);
});
