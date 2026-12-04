// Desktop and mobile SecretCard lifetime formatting tests (#982).
//   cd apps/client && nsh test SecretLifetime.test.tsx
import { expect, open, test } from "nsh/test";

const EXPECTED: [id: string, copy: string, fileOnly?: boolean][] = [
  ["sec-45s", "45 秒后删除"],
  ["sec-60s", "1 分钟后删除"],
  ["sec-75s", "1 分 15 秒后删除", true],
  ["sec-30m", "30 分钟后删除"],
  ["sec-1h", "1 小时后删除"],
  ["sec-90m", "1 小时 30 分钟后删除"],
  ["sec-24h", "24 小时后删除"],
];

for (const mode of ["desktop", "mobile"] as const) {
  test(`${mode} SecretCard formats lifetimes cleanly for broker and file deliveries`, async () => {
    const app = await open("./testing/SecretLifetimeApp.tsx", {
      platform: mode === "mobile" ? "ios" : "macos",
      width: mode === "mobile" ? 390 : 900,
      height: 2200,
      clock: {},
      host: { params: { mobile: mode === "mobile" ? "1" : "0" } },
    });
    await app.waitFor("id:secret:sec-24h");
    await app.wait(2000);

    for (const [id, copy, fileOnly] of EXPECTED) {
      if (fileOnly) {
        // File-only requests require selecting file delivery before the retention disclosure appears.
        expect(app.shows(`id:secret:${id} >> text:请选择一种交付方式，选好才能保存。`)).toBe(true);
        await app.press(`id:secret-delivery:${id}:file`);
      }
      expect(app.shows(`id:secret:${id} >> text:/${copy}/`)).toBe(true);
      if (!fileOnly) {
        // Switching broker -> file keeps the exact same formatted lifetime copy.
        await app.press(`id:secret-delivery:${id}:file`);
        expect(app.shows(`id:secret:${id} >> text:/存成本机私密文件，${copy}/`)).toBe(true);
      }
    }

    // No floating-point hour noise anywhere on screen (e.g. 0.020833333333333332).
    const allText = app.texts().join("\n");
    expect(allText).not.toMatch(/\d+\.\d+\s*小时后删除/);
    expect(allText).toContain("1 分 15 秒后删除");

    // Saving the 75-second secret also formats its saved lifetime cleanly.
    await app.type("id:secret-input:sec-75s", "sk-short-lived-fixture");
    await app.wait(2000);
    await app.press("id:secret-save:sec-75s");
    await app.waitFor("id:secret:sec-75s >> text:已保存");
    expect(app.shows("id:secret:sec-75s >> text:1 分 15 秒后删除")).toBe(true);
  });
}
