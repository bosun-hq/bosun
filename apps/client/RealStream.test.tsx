// No reflow jank while a long answer streams (#578), measured on a synthetic Markdown answer (table with inline code, lists, six
// fenced languages) fed into the real thread page in 37-character chunks that cut words, rows and fences. The headless API
// has no frame sizes, so what is measured is what causes layout work: how often each block was made (src/ui/makes.ts). Rule: of
// all the blocks only the one being written is made again; an earlier block keeps its identity through every chunk, nothing is
// made again when the stream ends, and a press on a block's own controls remakes no other block.
//   nsh test RealStream.test.tsx
import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;
const makes = async (app: App) => {
  await app.press("id:snapshot");
  return JSON.parse(app.texts().find((t) => t.startsWith("{")) ?? "{}") as Record<string, number>;
};

test("while the answer streams only the block being written is made again; ending the stream makes none", async () => {
  const app = await open("./probe/RealStreamProbe.tsx", { platform: "macos", width: 1100, height: 1000, clock: {} });
  await app.waitUntil(() => app.enabled("id:chunk"));
  const total = Number(app.texts().find((t) => t.startsWith("chunks:"))!.slice(7));
  expect(total).toBeGreaterThan(40);
  let previous: Record<string, number> = {};
  let order: string[] = [];
  let remade = 0;
  for (let i = 0; i < total; i++) {
    await app.press("id:chunk");
    const now = await makes(app);
    // The block most recently first made is the one being written (the chunk that closes it also opens the next block);
    // every other key keeps its count.
    const writing = order[order.length - 1];
    for (const key of Object.keys(now)) if (!(key in previous)) order.push(key);
    for (const key of Object.keys(previous)) {
      if (key !== writing) expect(`${key}=${now[key]}`).toBe(`${key}=${previous[key]}`);
      else if (now[key]! > previous[key]!) remade++;
    }
    previous = now;
  }
  const codes = Object.keys(previous).filter((key) => key.startsWith("code:"));
  const tables = Object.keys(previous).filter((key) => key.startsWith("table:"));
  expect(codes.length).toBe(6);
  expect(tables.length).toBeGreaterThan(0);
  // The stream really did remake the block it was writing (the measure is not blind).
  expect(remade).toBeGreaterThan(0);
  // The durable record replaces the stream: not one block is made again, and all six code blocks are still there.
  await app.press("id:finish");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(await makes(app)).toEqual(previous);
  for (let i = 0; i < 6; i++) expect(app.count(`id:code-block:real-md#${i}`)).toBe(1);
  // A press on one block's wrap control remakes no block, its own included.
  await app.press("id:code-block:real-md#2:wrap");
  expect(app.shows("id:code-block:real-md#2:scroll")).toBe(false);
  expect(await makes(app)).toEqual(previous);
});
