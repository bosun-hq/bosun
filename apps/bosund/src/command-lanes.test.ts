import { describe, expect, test } from "bun:test";
import { CommandLanes, commandLaneKey } from "./command-lanes.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("CommandLanes", () => {
  test("distinct thread lanes execute concurrently without cross-thread blocking", async () => {
    const lanes = new CommandLanes();
    const stalledA = deferred<void>();
    const events: string[] = [];

    // Thread A stalls indefinitely (simulating a 10s+ cold-start adapter open).
    const aDone = lanes.enqueueLane("thr_A", async () => {
      events.push("A:start");
      await stalledA.promise;
      events.push("A:end");
    });

    const startB = performance.now();
    await lanes.enqueueLane("thr_B", async () => {
      events.push("B:start");
      events.push("B:end");
    });
    const elapsedB = performance.now() - startB;

    // Thread B completed while Thread A is still stalled, with near-zero latency.
    expect(elapsedB).toBeLessThan(50);
    expect(events).toEqual(["A:start", "B:start", "B:end"]);

    // Thread C can also complete immediately while Thread A remains stalled.
    await lanes.enqueueLane("thr_C", async () => {
      events.push("C:done");
    });
    expect(events).toEqual(["A:start", "B:start", "B:end", "C:done"]);

    stalledA.resolve();
    await aDone;
    await lanes.idle();
    expect(events).toEqual(["A:start", "B:start", "B:end", "C:done", "A:end"]);
    expect(lanes.activeLaneCount).toBe(0);
    expect(lanes.pendingCount).toBe(0);
  });

  test("commands within the same thread lane remain strictly FIFO", async () => {
    const lanes = new CommandLanes();
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    const order: string[] = [];

    const p1 = lanes.enqueueLane("thr_A", async () => {
      order.push("1:start");
      await gate1.promise;
      order.push("1:end");
    });
    const p2 = lanes.enqueueLane("thr_A", async () => {
      order.push("2:start");
      await gate2.promise;
      order.push("2:end");
    });
    const p3 = lanes.enqueueLane("thr_A", async () => {
      order.push("3:start");
      order.push("3:end");
    });

    await Bun.sleep(10);
    expect(order).toEqual(["1:start"]);

    // Even if gate2 resolves first, item 2 must not start before item 1 ends.
    gate2.resolve();
    await Bun.sleep(10);
    expect(order).toEqual(["1:start"]);

    gate1.resolve();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(["1:start", "1:end", "2:start", "2:end", "3:start", "3:end"]);
  });

  test("enqueueGlobal acts as a full barrier before and after concurrent lanes (mailbox_end semantics)", async () => {
    const lanes = new CommandLanes();
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const gateGlobal = deferred<void>();
    const order: string[] = [];

    lanes.enqueueLane("thr_A", async () => {
      order.push("A1:start");
      await gateA.promise;
      order.push("A1:end");
    });
    lanes.enqueueLane("thr_B", async () => {
      order.push("B1:start");
      await gateB.promise;
      order.push("B1:end");
    });

    const globalDone = lanes.enqueueGlobal(async () => {
      order.push("mailbox_end:start");
      await gateGlobal.promise;
      order.push("mailbox_end:end");
    });

    const afterA = lanes.enqueueLane("thr_A", async () => {
      order.push("A2:run");
    });
    const afterC = lanes.enqueueLane("thr_C", async () => {
      order.push("C1:run");
    });

    await Bun.sleep(10);
    // Both pre-barrier lanes started concurrently; barrier has NOT started yet.
    expect(order).toEqual(["A1:start", "B1:start"]);

    // Releasing only A is not enough for the global barrier.
    gateA.resolve();
    await Bun.sleep(10);
    expect(order).toEqual(["A1:start", "B1:start", "A1:end"]);

    // Releasing B lets mailbox_end start, while post-barrier lanes remain blocked.
    gateB.resolve();
    await Bun.sleep(10);
    expect(order).toEqual(["A1:start", "B1:start", "A1:end", "B1:end", "mailbox_end:start"]);

    // Releasing mailbox_end allows both post-barrier lanes (A2 and C1) to run.
    gateGlobal.resolve();
    await Promise.all([globalDone, afterA, afterC]);
    expect(order.slice(0, 6)).toEqual([
      "A1:start", "B1:start", "A1:end", "B1:end", "mailbox_end:start", "mailbox_end:end",
    ]);
    expect(new Set(order.slice(6))).toEqual(new Set(["A2:run", "C1:run"]));
  });

  test("back-to-back global barriers run strictly sequentially", async () => {
    const lanes = new CommandLanes();
    const g1 = deferred<void>();
    const order: string[] = [];

    const p1 = lanes.enqueueGlobal(async () => {
      order.push("g1:start");
      await g1.promise;
      order.push("g1:end");
    });
    const p2 = lanes.enqueueGlobal(async () => {
      order.push("g2:start");
      order.push("g2:end");
    });

    await Bun.sleep(10);
    expect(order).toEqual(["g1:start"]);

    g1.resolve();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["g1:start", "g1:end", "g2:start", "g2:end"]);
  });

  test("errors in one lane or barrier never poison that lane, other lanes, or future barriers", async () => {
    const errors: string[] = [];
    const lanes = new CommandLanes((error) => {
      errors.push(error instanceof Error ? error.message : String(error));
    });
    const ran: string[] = [];

    await Promise.all([
      lanes.enqueueLane("thr_A", async () => {
        ran.push("A1");
        throw new Error("boom-A1");
      }),
      lanes.enqueueLane("thr_A", async () => {
        ran.push("A2");
      }),
      lanes.enqueueLane("thr_B", async () => {
        ran.push("B1");
      }),
    ]);

    await lanes.enqueueGlobal(async () => {
      ran.push("G1");
      throw new Error("boom-G1");
    });

    await lanes.enqueueLane("thr_A", async () => {
      ran.push("A3");
    });

    await lanes.idle();
    expect(errors).toEqual(["boom-A1", "boom-G1"]);
    expect(ran).toContain("A1");
    expect(ran).toContain("A2");
    expect(ran).toContain("B1");
    expect(ran).toContain("G1");
    expect(ran).toContain("A3");
    expect(ran.indexOf("A1")).toBeLessThan(ran.indexOf("A2"));
    expect(ran.indexOf("A2")).toBeLessThan(ran.indexOf("G1"));
    expect(ran.indexOf("G1")).toBeLessThan(ran.indexOf("A3"));
  });

  test("idle() waits for work transitively enqueued by running tasks", async () => {
    const lanes = new CommandLanes();
    const order: string[] = [];

    lanes.enqueueLane("thr_A", async () => {
      order.push("outer");
      lanes.enqueueLane("thr_B", async () => {
        await Bun.sleep(15);
        order.push("inner");
      });
    });

    await lanes.idle();
    expect(order).toEqual(["outer", "inner"]);
  });

  test("detached background work spawned inside a lane does not block subsequent lane commands", async () => {
    const lanes = new CommandLanes();
    const backgroundGate = deferred<void>();
    const order: string[] = [];

    lanes.enqueueLane("thr_A", async () => {
      order.push("queue_msg_1");
      // Simulates `void this.dispatchNext()` detached from send(delivery: "queue").
      void (async () => {
        await backgroundGate.promise;
        order.push("bg_dispatch_done");
      })();
    });

    const start2 = performance.now();
    await lanes.enqueueLane("thr_A", async () => {
      order.push("queue_msg_2");
    });
    expect(performance.now() - start2).toBeLessThan(50);
    expect(order).toEqual(["queue_msg_1", "queue_msg_2"]);

    backgroundGate.resolve();
    await Bun.sleep(10);
    expect(order).toEqual(["queue_msg_1", "queue_msg_2", "bg_dispatch_done"]);
  });

  test("enqueue() routes non-empty keys to lanes and null/undefined/empty to global barrier", async () => {
    const lanes = new CommandLanes();
    const gate = deferred<void>();
    const order: string[] = [];

    const p1 = lanes.enqueue("thr_1", async () => {
      order.push("thr_1:start");
      await gate.promise;
      order.push("thr_1:end");
    });
    const p2 = lanes.enqueue(null, async () => {
      order.push("global");
    });
    const p3 = lanes.enqueue("", async () => {
      order.push("empty-as-global");
    });

    await Bun.sleep(10);
    expect(order).toEqual(["thr_1:start"]);
    gate.resolve();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(["thr_1:start", "thr_1:end", "global", "empty-as-global"]);
  });
});

describe("commandLaneKey", () => {
  test("extracts thread key for single-thread commands and wrappers", () => {
    expect(commandLaneKey({ op: "send", thread: "thr_1", delivery: "queue", text: "hi" })).toBe("thr_1");
    expect(commandLaneKey({ op: "send", thread: "thr_1", delivery: "new", text: "hi" })).toBe("thr_1");
    expect(commandLaneKey({ op: "interrupt", thread: "thr_1", run: "run_1" })).toBe("thr_1");
    expect(commandLaneKey({ op: "queue_edit", thread: "thr_1", queuedItem: "itm_1", action: "cancel" })).toBe("thr_1");
    expect(commandLaneKey({ op: "approve", thread: "thr_1" })).toBe("thr_1");
    expect(commandLaneKey({ op: "answer", thread: "thr_1" })).toBe("thr_1");
    expect(commandLaneKey({ op: "thread_create", thread: "thr_new" })).toBe("thr_new");
    expect(commandLaneKey({ op: "permission_mode_set", thread: "thr_1", mode: "auto" })).toBe("thr_1");
    expect(commandLaneKey({ body: { op: "send", thread: "thr_wrapped" } })).toBe("thr_wrapped");
    expect(commandLaneKey({ t: "cmd", thread: "thr_env" })).toBe("thr_env");
    expect(commandLaneKey({ thread: "thr_plain" })).toBe("thr_plain");
  });

  test("returns null for global barrier ops, multi-thread ops, and non-command messages", () => {
    expect(commandLaneKey({ t: "mailbox_end", count: 4 })).toBeNull();
    expect(commandLaneKey({ t: "presence", device: "dev_1", online: true })).toBeNull();
    expect(commandLaneKey({ op: "thread_delete", thread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "thread_fork", thread: "thr_2", sourceThread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "thread_continue_import", thread: "thr_2", sourceThread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "pr.checkout", thread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "command_result", thread: "thr_1", replyTo: "cmd_1" })).toBeNull();
    expect(commandLaneKey({ op: "task_send", thread: "thr_child", parentThread: "thr_parent" })).toBeNull();
    expect(commandLaneKey({ op: "task_spawn", thread: "thr_parent" })).toBeNull();
    expect(commandLaneKey({ op: "permission_rule_edit", thread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "machine_rename", name: "mac" })).toBeNull();
    expect(commandLaneKey({ op: "workspace_action", thread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "mcp_auth_start", thread: "thr_1" })).toBeNull();
    expect(commandLaneKey({ op: "quota_refresh" })).toBeNull();
    expect(commandLaneKey({ t: "cmd", id: "cmd_1", ct: "sealed" })).toBeNull();
    expect(commandLaneKey({ thread: "   " })).toBeNull();
    expect(commandLaneKey(null)).toBeNull();
    expect(commandLaneKey(undefined)).toBeNull();
    expect(commandLaneKey("thr_1")).toBeNull();
  });
});
