// Capture of a table with inline Markdown in its cells (#578): `nsh test TableInlineShots.test.tsx --target macos`
// writes screenshots/claude-ui-578-table-inline/table-{light,dark}.png (rename them before / after to compare).
import { expect, open, test } from "nsh/test";

test("a table with inline code, emphasis and an escaped pipe, light and dark", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const app = await open("./testing/TableInlineApp.tsx", { platform: "macos", width: 760, height: 430, colorScheme: scheme });
    await app.waitUntil(() => app.texts().some((t) => t.includes("平均")));
    expect(app.shows("id:assistant:tbl-a1")).toBe(true);
    await app.wait(200);
    await app.screenshot(`screenshots/claude-ui-578-table-inline/table-${scheme}.png`).catch(() => undefined);
    app.dispose();
  }
}, 120000);
