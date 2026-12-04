// Captures of the final Markdown states into screenshots/578-markdown-final/ (#578): a task list, a click-to-load image chip and a
// 45-line code block (part a), a 20-row table (part b), collapsed and opened. `PREFIX` is `after` for this branch; the same file on
// origin/main with `before` gives the other side (there the long block and table are whole and the image is a chip).
// `nsh test FinalStatesShots.test.tsx --target macos`; headless it is a smoke test. Fixtures, not a real thread.
import { expect, open, test } from "nsh/test";

const PREFIX = "after";
const DIR = "screenshots/578-markdown-final";

for (const scheme of ["light", "dark"] as const) {
  for (const part of ["a", "b"]) {
    test(`final states ${part} (${scheme})`, async () => {
      const app = await open("./testing/FinalStatesApp.tsx", {
        platform: "macos", width: 900, height: part === "a" ? 1000 : 900, colorScheme: scheme, host: { params: { part } },
      });
      await app.waitUntil(() => app.texts().some((t) => t.includes("step1 ") || t === "item_1"));
      await app.wait(300);
      await app.screenshot(`${DIR}/${PREFIX}-states-${part}-${scheme}.png`).catch(() => undefined);
      if (PREFIX === "after" && part === "b") {
        await app.press("label:显示全部 20 行");
        expect(app.texts()).toContain("item_20");
        await app.wait(200);
        await app.screenshot(`${DIR}/${PREFIX}-states-b-open-${scheme}.png`).catch(() => undefined);
      }
      app.dispose();
    });
  }
}
