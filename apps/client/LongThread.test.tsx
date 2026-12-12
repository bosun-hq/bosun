// 5,000-message thread (BOS-006 criteria): open it, stream a long reply at the bottom and scroll
// through the history meanwhile. Same generator and seed as the spike (src/data/longHistory.ts).
//   nsh test LongThread.test.tsx --filter short                     # quick check
//   nsh test LongThread.test.tsx --filter full --target macos --fps -v   # the fps run
// `full` repeats the spike's steps (three 3,000-point round trips, then 20,000 points up);
// `short` does one 1,500-point round trip and 4,000 points. Scrolls move 10 points a frame.
import { expect, open, test } from "nsh/test";

const log = (step: string, ms: number) => console.log(JSON.stringify({ step, ms: Math.round(ms) }));

async function run(rounds: number, round: number, far: number) {
  const t0 = performance.now();
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("id:timeline");
  log("open", performance.now() - t0);

  const t1 = performance.now();
  await app.press("id:thread:t-long");
  // The title shows twice once the thread is open: in the sidebar and in the header.
  await app.waitUntil(() => app.texts().filter((t) => t === "pay-gateway 历史（T3 导入）").length === 2);
  await app.waitFor("id:assistant:h4999", { timeout: 30_000 });
  log("open-long-thread", performance.now() - t1);

  await app.waitFor("id:imported-history");
  await app.waitFor("id:resume-import");
  await app.press("id:resume-import");
  await app.waitFor("text:已续接 T3 原生会话");

  // A long reply (~400 tokens at 30 tokens/s) streams at the bottom while the user scrolls.
  await app.type("id:composer", "把这段历史总结一下");
  await app.submit("id:composer");
  await app.waitFor("id:streaming");
  await app.wait(1_000);
  for (let r = 0; r < rounds; r++) {
    const s = performance.now();
    await app.scroll("id:timeline", -round);
    await app.scroll("id:timeline", round);
    log(`scroll-round-${r}`, performance.now() - s);
  }
  const s = performance.now();
  await app.scroll("id:timeline", -far);
  log("scroll-far", performance.now() - s);
  if (far >= 20_000) {
    // The scrolling run must reach rows outside the latest 80-record page.
    const olderVisible = Array.from({ length: 500 }, (_, i) => 4919 - 2 * i)
      .some((seq) => app.shows(`id:assistant:h${seq}`));
    expect(olderVisible).toBe(true);
  }
  await app.scroll("id:timeline", far + 2_000);
  await app.waitFor("text:把这段历史总结一下");
  // The reply finishes and the composer is idle again.
  await app.waitFor("id:streaming", { state: "gone", timeout: 30_000 });
  expect(app.texts().join("\n")).not.toContain("↵ 发送 · ⇧↵ 换行");
  // Resuming an import creates a writable continuation. The recent-row cap can fold the original history.
  expect(app.shows("id:thread:continued-native-t-long")).toBe(true);
  if (!app.shows("id:thread:t-long")) await app.press("id:group-more:pay-gateway@mac-mini");
  expect(app.shows("id:thread:t-long")).toBe(true);
}

test("5,000 messages: stream and scroll (short)", () => run(1, 1_500, 4_000), 120_000);

test("5,000 messages: stream and scroll (full)", () => run(3, 3_000, 20_000), 300_000);
