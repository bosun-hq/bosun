import { expect, test } from "bun:test";
import { connectLocalPair } from "../../apps/client/src/enrollment/local-pair";

function port() {
  return {
    async connect() { return 1; }, async start() {}, async send() {},
    async receive(): Promise<string | null> { return null; }, async check() {}, async close(_id: number) {},
  };
}

test("an available authenticated socket does not reinstall the service", async () => {
  let starts = 0;
  const link = await connectLocalPair({ ...port(), async start() { starts++; } }, new AbortController().signal);
  expect(starts).toBe(0);
  link.close();
});

test("local startup installs once and retries until the socket is ready", async () => {
  let starts = 0, connects = 0;
  const link = await connectLocalPair({
    ...port(),
    async start() { starts++; },
    async connect() { if (++connects < 3) throw new Error("not ready"); return 42; },
  }, new AbortController().signal);
  expect(starts).toBe(1);
  expect(connects).toBe(3);
  link.close();
});

test("cancellation while service startup is pending never retries or pairs", async () => {
  const abort = new AbortController();
  let finish!: () => void;
  let connects = 0;
  const started = new Promise<void>(resolve => { finish = resolve; });
  const connection = connectLocalPair({
    ...port(), async connect() { connects++; throw new Error("not ready"); },
    start: () => started,
  }, abort.signal);
  await Promise.resolve();
  abort.abort();
  await expect(connection).rejects.toBeDefined();
  finish();
  await Promise.resolve();
  expect(connects).toBe(1);
});

test("a connection arriving after cancellation is released", async () => {
  const abort = new AbortController();
  let finish!: (id: number) => void;
  let released!: () => void;
  const closed = new Promise<void>(resolve => { released = resolve; });
  const connection = connectLocalPair({
    ...port(), connect: () => new Promise<number>(resolve => { finish = resolve; }),
    async close(id) { expect(id).toBe(73); released(); },
  }, abort.signal);
  abort.abort();
  await expect(connection).rejects.toBeDefined();
  finish(73);
  await closed;
});
