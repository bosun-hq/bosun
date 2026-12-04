// Capture of the inline code chips of a reply (#578), next to the T3 reference crop: `nsh test InlineCodeShots.test.tsx --target macos`
// writes screenshots/578-markdown-final/inline-code-{light,dark}.png (2x). Headless it is a smoke test.
import { expect, open, test } from "nsh/test";

test("inline code in a paragraph, light and dark", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const app = await open("./testing/InlineCodeApp.tsx", { platform: "macos", width: 810, height: 150, colorScheme: scheme });
    await app.waitUntil(() => app.texts().some((t) => t.includes("dev.bosun.client")));
    expect(app.texts().join("")).toContain("dev.bosun.client.activity");
    await app.wait(200);
    await app.screenshot(`screenshots/578-markdown-final/inline-code-${scheme}.png`).catch(() => undefined);
    app.dispose();
  }
});
