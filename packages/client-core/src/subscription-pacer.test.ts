import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { SubscriptionPacer } from "./subscription-pacer.ts";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function setup(ranks: Record<string, number> = {}) {
  let now = 0;
  const sent: string[] = [];
  const held = new Set<string>();
  const pacer = new SubscriptionPacer({
    send: message => { sent.push(message.thread); },
    rank: thread => ranks[thread] ?? 0,
    held: thread => { held.add(thread); },
    now: () => now,
  });
  const pass = (ms: number) => {
    for (let step = 0; step < ms; step += 5) {
      now += 5;
      jest.advanceTimersByTime(5);
    }
  };
  const ask = (...threads: string[]) => { for (const thread of threads) pacer.subscribe({ v: 0, t: "sub", thread }); };
  const answer = (thread: string) => pacer.receive({ t: "page_end", thread, more: false });
  return { pacer, sent, held, pass, ask, answer };
}

const threads = (count: number) => Array.from({ length: count }, (_, n) => `thr_${n}`);

describe("SubscriptionPacer", () => {
  test("a few requests are open at once, the most recent threads first", () => {
    const { pacer, sent, pass, ask, answer } = setup({ thr_7: 50 });
    ask(...threads(100));
    pass(10);
    expect(sent).toHaveLength(12);
    expect(sent.slice(0, 3)).toEqual(["thr_7", "thr_99", "thr_98"]);
    pacer.open("thr_3");
    pass(10);
    expect(sent).toHaveLength(12);
    answer("thr_7");
    pass(10);
    expect(sent.at(-1)).toBe("thr_3");
  });

  test("200 threads take a few seconds, below the account's message rate", () => {
    const { sent, pass, ask, answer } = setup();
    ask(...threads(200));
    let seconds = 0;
    for (let answered = 0; sent.length < 200 && seconds < 20; seconds += 0.01) {
      pass(10);
      while (answered < sent.length) answer(sent[answered++]!);
    }
    expect(seconds).toBeGreaterThan(3);
    expect(seconds).toBeLessThan(4);
  });

  test("after a cut it asks half as often, and as before a minute later", () => {
    const { pacer, sent, pass, ask, answer } = setup();
    const inOneSecond = () => {
      const before = sent.length;
      for (let step = 0; step < 100; step++) {
        pass(10);
        for (const thread of sent) answer(thread);
      }
      return sent.length - before;
    };
    pacer.slowDown();
    ask(...threads(100));
    expect(inOneSecond()).toBeWithin(23, 28);
    pass(60_000);
    ask(...threads(200));
    inOneSecond();
    expect(inOneSecond()).toBeWithin(47, 53);
  });

  test("a thread read again from an earlier place waits for its turn, before threads that did not start", () => {
    const { sent, pass, ask, answer } = setup();
    ask(...threads(30));
    pass(10);
    const first = [...sent];
    first.forEach(answer);
    pass(10);
    expect(sent).toHaveLength(24);
    ask(first[0]!);
    pass(10);
    expect(sent).toHaveLength(24);
    answer(sent[12]!);
    pass(10);
    expect(sent.at(-1)).toBe(first[0]!);
  });

  test("threads beyond the connection's limit wait until the user opens them", () => {
    const { pacer, sent, held, pass, ask } = setup();
    pacer.reset(26);
    ask(...threads(4));
    pass(10);
    expect(sent).toEqual(["thr_3", "thr_2"]);
    expect([...held].sort()).toEqual(["thr_0", "thr_1"]);
    pacer.open("thr_0");
    pass(10);
    expect(sent.at(-1)).toBe("thr_0");
    expect(pacer.refused("thr_0")).toBe(true);
    expect(pacer.refused("thr_1")).toBe(false);
  });

  test("a request without an answer does not hold up the others", () => {
    const { pacer, sent, pass, ask } = setup();
    ask(...threads(12));
    pass(10);
    pacer.subscribe({ v: 0, t: "sub", thread: "thr_late" });
    pass(4_000);
    expect(sent).toHaveLength(12);
    pass(1_100);
    expect(sent.at(-1)).toBe("thr_late");
  });
});
