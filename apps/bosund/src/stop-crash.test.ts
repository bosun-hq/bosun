// The crash matrix of a cancelled paused attempt (protocol §5.7): the daemon's limit owner is killed at each boundary,
// restarted on the same state.db, and the cancel repeated. Nothing is ever resubmitted, no turn that may have been
// written is released early, and one terminal acknowledgement goes per send.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT_ITEM, parseLimitRecord } from "@bosun/protocol";
import { until } from "./testing/e2e.ts";
import { CHILD, COMMAND, ID, openOwner, type Boundary, type Owner } from "./testing/stop-crash.ts";

let dir: string;
let owner: Owner | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bosun-stop-crash-")); });
afterEach(() => {
  owner?.close();
  owner = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** Run the owner to `at`, let it kill itself, and restart on what it left. */
async function crashAt(at: Boundary): Promise<Owner> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "testing/stop-crash.ts"), dir, at],
    { env: { ...process.env, NODE_ENV: "test" }, stdout: "inherit", stderr: "inherit" });
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  owner = openOwner(dir);
  await owner.limit.recover();
  return owner;
}

const row = (o: Owner) => o.store.log.db.query<{ delivery: string; settled: string | null; closed_at: number | null; process: string | null }, []>(
  "SELECT delivery, settled, closed_at, process FROM runtime_submission").all();
const result = (o: Owner) => {
  const progress = o.store.pendingCommand(COMMAND.from, COMMAND.id)?.progress;
  return progress?.kind === "final" ? progress.result : progress?.kind;
};
const record = (o: Owner) => parseLimitRecord(o.store.item(CHILD, LIMIT_ITEM));
const drive = async (o: Owner) => {
  o.limit.requestStop(ID.attempt);
  await Bun.sleep(30);
  await o.limit.settled();
};
/** The pause is cancelled, unless a continue was found to have run: that completed it, and the record stands. */
async function completes(o: Owner, pause: "cancelled" | "completed" = "cancelled") {
  o.limit.requestStop(ID.attempt);
  await until(() => !o.journal.stopRequested(ID.attempt), 3000, "stop complete");
  await o.limit.settled();
  expect(record(o).status).toBe(pause);
  expect(o.store.limitRuntime(CHILD)).toBeNull();
  expect(row(o).filter(entry => entry.closed_at === null)).toEqual([]);
  expect(o.acks()).toEqual(["cancelled"]);
}

test("killed after the cancel was recorded and before any continue: nothing runs and the pause is cleaned up", async () => {
  const o = await crashAt("cancelled");
  expect(row(o)).toEqual([]);
  await expect(o.resume()).rejects.toMatchObject({ code: "busy" });
  expect(o.starts).toBe(0);
  await completes(o);
});

test("killed after the reservation and before binding: the row was never written", async () => {
  const o = await crashAt("reserved");
  expect(row(o)).toMatchObject([{ settled: "never_written", process: null }]);
  expect(row(o)[0]!.closed_at).not.toBeNull();
  expect(result(o)).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  expect(o.starts).toBe(0);
  o.cancel();
  await completes(o);
});

for (const at of ["bound", "written"] as const) {
  test(`killed ${at === "bound" ? "after binding and before the write" : "after the write and before the reply"}: held until proof`, async () => {
    const o = await crashAt(at);
    expect(row(o)).toMatchObject([{ settled: null, closed_at: null }]);
    expect(row(o)[0]!.process).not.toBeNull();
    o.cancel();
    await drive(o);
    expect(o.acks()).toEqual([]);
    expect(record(o).status).toBe("waiting");
    // A restart alone proves nothing.
    o.close();
    owner = openOwner(dir);
    await owner.limit.recover();
    await drive(owner);
    expect(owner.acks()).toEqual([]);
    expect(owner.starts).toBe(0);
    owner.boot.id = "boot-2";
    await completes(owner);
    expect(row(owner)).toMatchObject([{ settled: "rebooted" }]);
  });
}

test("a turn adopted from native history releases the cancel and leaves the finished command as it was", async () => {
  const o = await crashAt("written");
  expect(result(o)).toMatchObject({ outcome: "indeterminate" });
  const final = JSON.stringify(result(o));
  o.history.finished = true;
  o.cancel();
  await completes(o, "completed");
  expect(row(o)).toMatchObject([{ settled: "native_end" }]);
  expect(JSON.stringify(result(o))).toBe(final);
  expect(o.starts).toBe(0);
});

test("killed after the rows settled and before the completing step committed: it completes once, after recovery", async () => {
  const o = await crashAt("settled");
  expect(o.journal.stopRequested(ID.attempt)).toBe(true);
  expect(row(o)).toMatchObject([{ settled: "rebooted", closed_at: null }]);
  expect(o.acks()).toEqual([]);
  o.boot.id = "boot-2";
  await completes(o);
});

test("killed after the completing step and before the acknowledgement drained: it drains once", async () => {
  const o = await crashAt("completed");
  expect(o.journal.stopRequested(ID.attempt)).toBe(false);
  expect(o.acks()).toEqual(["cancelled"]);
  // The repeated cancel on a terminal row sends its stored outcome again; each send is one acknowledgement.
  o.cancel();
  expect(o.acks()).toEqual(["cancelled", "cancelled"]);
});
