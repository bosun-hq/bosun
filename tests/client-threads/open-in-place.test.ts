// Opening the 配置警告 group without moving its row (apps/client/src/ui/cards/open-in-place.ts), with a fake List and fake frames.
import { expect, test } from "bun:test";
import { LOCK_MS, toggleInPlace, type Place } from "../../apps/client/src/ui/cards/open-in-place";

const frame = (y: number, height: number) => ({ pagePosition: { y }, bounds: { size: { height } } });

/**
 * A group, closed, as the timeline shows it: a 600pt list from y=100, the group's item at y=140 with its row at y=150 (50pt below the
 * list's top); the last row ends where the list ends. `rowAfter` is where the row is once the rows are laid out.
 */
function fake(options: { lastBottom?: number; rowAfter?: number; measureThrows?: boolean; index?: () => number; hangs?: boolean } = {}) {
  let open = false;
  const log = { toggles: 0, scrolls: [] as unknown[] };
  const afterLayout: (() => void)[] = [];
  let rowReads = 0;
  const list = {
    measure: () => {
      if (options.measureThrows) throw new Error("not laid out");
      return Promise.resolve(frame(100, 600));
    },
    scrollToIndex: (scroll: unknown) => { log.scrolls.push(scroll); },
  };
  const place: Place = {
    open: () => open,
    toggle: () => { log.toggles++; open = !open; },
    list,
    current: (held) => held === list,
    last: () => "last",
    frameOfRow: async (id) => id === "last" ? { y: 640 - 12 - 40 + (options.lastBottom ?? 0), height: 40 } : { y: 140, height: 80 },
    row: () => ({ measure: async () => frame(rowReads++ === 0 ? 150 : options.rowAfter ?? 150, 44) }),
    index: options.index ?? (() => 7),
    afterLayout: (next) => { if (!options.hangs) afterLayout.push(next); },
  };
  return { place, log, open: () => open, layout: () => { for (const next of afterLayout.splice(0)) next(); } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a closed group opens; an open one closes at once", async () => {
  const closed = fake();
  toggleInPlace("a", closed.place);
  await settle();
  expect(closed.open()).toBe(true);
  closed.layout();
  await settle();
  toggleInPlace("a", closed.place);
  expect(closed.open()).toBe(false);
  expect(closed.log.toggles).toBe(2);
});

test("a second tap while the first is still being opened changes nothing", async () => {
  const group = fake();
  toggleInPlace("b", group.place);
  toggleInPlace("b", group.place);
  toggleInPlace("b", group.place);
  await settle();
  expect(group.log.toggles).toBe(1);
  expect(group.open()).toBe(true);
  // Settled, the next tap is a tap again.
  group.layout();
  await settle();
  toggleInPlace("b", group.place);
  expect(group.open()).toBe(false);
});

test("not following the end: the list is left alone, nothing is restored", async () => {
  // The last row ends 300pt below the viewport's end.
  const group = fake({ lastBottom: 300, rowAfter: 20 });
  toggleInPlace("c", group.place);
  await settle();
  group.layout();
  await settle();
  expect(group.open()).toBe(true);
  expect(group.log.scrolls).toEqual([]);
});

test("following the end and the row where it was (within 1.5pt): the list is left alone", async () => {
  for (const rowAfter of [150, 151.4, 148.6]) {
    const group = fake({ rowAfter });
    toggleInPlace(`d${rowAfter}`, group.place);
    await settle();
    group.layout();
    await settle();
    expect(group.log.scrolls).toEqual([]);
  }
});

test("following the end and the row carried elsewhere, on screen or not: its item goes back where it was, at the index it has now", async () => {
  for (const rowAfter of [120, 160, 102, -60, 900]) {
    let index = 7;
    const group = fake({ rowAfter, index: () => index });
    toggleInPlace(`e${rowAfter}`, group.place);
    await settle();
    // Older rows were added above while the rows were being laid out.
    index = 12;
    group.layout();
    await settle();
    // The item was 40pt below the list's top (140 - 100).
    expect(group.log.scrolls).toEqual([{ index: 12, viewPosition: 0, viewOffset: 40, animated: false }]);
  }
});

test("a layout that throws on the spot, or fails, still opens the group once, and the next tap is a tap", async () => {
  const group = fake({ measureThrows: true });
  toggleInPlace("f", group.place);
  await settle();
  expect(group.log.toggles).toBe(1);
  expect(group.open()).toBe(true);
  toggleInPlace("f", group.place);
  expect(group.open()).toBe(false);
  const failing = fake();
  failing.place.frameOfRow = () => Promise.reject(new Error("gone"));
  toggleInPlace("f2", failing.place);
  await settle();
  expect(failing.log.toggles).toBe(1);
  toggleInPlace("f2", failing.place);
  expect(failing.log.toggles).toBe(2);
});

test("a toggle that throws does not leave the group locked", async () => {
  const group = fake();
  let fail = true;
  const toggle = group.place.toggle;
  group.place.toggle = () => { if (fail) { fail = false; throw new Error("store"); } toggle(); };
  toggleInPlace("g", group.place);
  await settle();
  // The first toggle threw, the retry in the failure path went through: opened once.
  expect(group.open()).toBe(true);
  toggleInPlace("g", group.place);
  expect(group.open()).toBe(false);
});

test("a layout that never finishes lets go of the group after a second", async () => {
  const group = fake({ hangs: true });
  toggleInPlace("h", group.place);
  await settle();
  expect(group.open()).toBe(true);
  toggleInPlace("h", group.place);
  expect(group.open()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, LOCK_MS + 100));
  toggleInPlace("h", group.place);
  expect(group.open()).toBe(false);
});

test("without a list the group just opens", () => {
  const group = fake();
  toggleInPlace("i", { ...group.place, list: undefined });
  expect(group.open()).toBe(true);
});
