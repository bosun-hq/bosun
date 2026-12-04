// Captures of the code block states into screenshots/claude-ui-578-markdown/ (#578), before and
// after, light and dark: `nsh test CodeBlockShots.test.tsx --target macos`, then compose.sh for the
// pairs with the board. Headless it only checks that every state renders. The board has no
// fenced-code figure, so the pairs put a crop of Desktop-Thread (reply text and its diff block, the
// only code on the board) beside the old and the new block.
import { expect, open, test } from "nsh/test";

const dir = "screenshots/claude-ui-578-markdown";
// Window heights that fit each state's content (points; the capture is 2x).
const heights: Record<string, number> = { short: 215, long: 385, unlabelled: 185, table: 305, streaming: 275, wrapped: 405 };

const start = async (state: string, scheme: "light" | "dark", version: "before" | "after") => {
  const app = await open("./testing/CodeBlockShotsApp.tsx", { platform: "macos", width: 740, height: heights[state] ?? 300, colorScheme: scheme });
  if (version === "before") await app.press("id:show:before");
  return app;
};
const shoot = async (app: Awaited<ReturnType<typeof start>>, name: string) => {
  await app.wait(150);
  await app.screenshot(`${dir}/${name}.png`).catch(() => undefined);
};

test("every code block state renders before and after, light and dark", async () => {
  for (const scheme of ["light", "dark"] as const) {
    for (const version of ["before", "after"] as const) {
      for (const state of ["short", "long", "unlabelled", "table", "streaming"]) {
        const app = await start(state, scheme, version);
        await app.press(`id:show:${state}`);
        expect(app.shows("id:column")).toBe(true);
        await shoot(app, `${state}-${version}-${scheme}`);
        app.dispose();
      }
    }
    // After only: the long block wrapped, and the copy a block without a language shows on hover.
    const wrapped = await start("wrapped", scheme, "after");
    await wrapped.press("id:show:long");
    await wrapped.press("id:code-block:shot#1:wrap");
    await shoot(wrapped, `wrapped-after-${scheme}`);
    wrapped.dispose();
    const hover = await start("unlabelled", scheme, "after");
    await hover.press("id:show:unlabelled");
    await hover.hover("id:code-block:shot#0");
    await shoot(hover, `unlabelled-hover-after-${scheme}`);
    hover.dispose();
  }
}, 240000);
