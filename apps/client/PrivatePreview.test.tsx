import { expect, open, test } from "nsh/test";

test("file tab draws local syntax colors and replaces code with two native PDF pages", async () => {
  const app = await open("./testing/PrivatePreviewApp.tsx", { platform: "macos", width: 900, height: 950 });
  await app.waitFor("id:file-node:code.ts");
  await app.press("id:file-node:code.ts");
  await app.waitFor("text:const verification = 42;");
  expect(app.spanStyle("id:file-preview >> text:const").color).toBe("#9a3b8fff");
  await app.press("id:file-node:document.pdf");
  await app.waitFor("id:preview-image:0");
  await app.waitFor("id:preview-image:1");
  expect(app.shows("text:const verification = 42;")).toBe(false);
  await app.press("关闭预览");
  expect(app.shows("id:preview-image:0")).toBe(false);
  expect(app.shows("id:preview-image:1")).toBe(false);
});
