import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { canRunReplicas, startReplicas, until, type ReplicaCluster } from "./harness.ts";
import { webAndMachine, type WebAndMachine } from "./people.ts";

const ROUND_TRIP_MS = 50;
const PARTS = 80;

describe.skipIf(!canRunReplicas)(`the database is ${ROUND_TRIP_MS} ms away`, () => {
  let cluster: ReplicaCluster;
  let both: WebAndMachine;
  beforeAll(async () => {
    cluster = await startReplicas({ relays: 0, databaseRoundTripMs: ROUND_TRIP_MS });
    const [a, b] = cluster.api.ready() as [string, string];
    both = await webAndMachine(cluster, { replica: a }, { replica: b });
  }, 60_000);
  afterAll(async () => { await both?.close(); await cluster?.close(); }, 30_000);

  /** Follows a reply of `PARTS` numbers on the page and compares each with the moment when the machine wrote it. */
  async function follow(send: () => Promise<string | void>, thread?: string) {
    const from = performance.now();
    const shown: number[] = [];
    const reply = () => thread && both.items(thread).findLast(item => item.kind === "assistant");
    const sending = send().then(id => { thread ??= id as string; });
    await until(() => {
      const item = reply();
      if (!item || item.kind !== "assistant" || item.md.startsWith("echo")) return false;
      const complete = item.md.split(" ").length - 1;
      while (shown.length < complete) shown.push(performance.now());
      return !item.streaming;
    }, 20_000, "the whole reply");
    await sending;
    const { streamed } = both.daemon.adapters.at(-1)!;
    expect(streamed).toHaveLength(PARTS);
    expect(shown).toHaveLength(PARTS);
    const lags = shown.map((at, part) => Math.round(at - streamed[part]!));
    const result = {
      machineStartedMs: Math.round(streamed[0]! - from), firstShownMs: Math.round(shown[0]! - from),
      middleLagMs: lags[PARTS / 2]!, lastLagMs: lags.at(-1)!, maxLagMs: Math.max(...lags),
      steps: new Set(shown.map(Math.round)).size,
    };
    console.log(JSON.stringify({ databaseRoundTripMs: ROUND_TRIP_MS, ...result }));
    return result;
  }

  test("a reply appears while it is written, without falling behind", async () => {
    const thread = await both.create("start");
    await until(() => both.answers(thread).length === 1, 15_000, "the first answer");
    await Bun.sleep(3000);
    const result = await follow(async () => { await both.session.sendMessage(thread, `stream ${PARTS} 40`); }, thread);
    // One query for each part would add up to seconds here.
    expect(result.maxLagMs).toBeLessThan(1000);
    expect(result.lastLagMs).toBeLessThan(400);
    expect(result.steps).toBeGreaterThan(PARTS / 4);
  }, 60_000);

  test("a message counts as sent when the service keeps it, before the machine answers", async () => {
    const thread = await both.create("start");
    await until(() => both.answers(thread).length === 1, 15_000, "the first answer");
    await Bun.sleep(2000);
    const from = performance.now();
    let storedMs = Infinity;
    await both.session.sendMessage(thread, "hello", undefined, undefined, () => { storedMs = Math.round(performance.now() - from); });
    const takenMs = Math.round(performance.now() - from);
    console.log(JSON.stringify({ databaseRoundTripMs: ROUND_TRIP_MS, storedMs, takenMs }));
    // One statement, while the answer of the machine needs several.
    expect(storedMs).toBeLessThan(takenMs / 2);
    await until(() => both.answers(thread).length === 2, 15_000, "the second answer");
  }, 60_000);

  test("the first reply of a new conversation", async () => {
    const result = await follow(() => both.create(`stream ${PARTS} 40`));
    expect(result.lastLagMs).toBeLessThan(400);
  }, 60_000);
});
