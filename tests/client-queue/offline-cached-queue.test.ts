import { describe, expect, test } from "bun:test";
import { b64u } from "@bosun/protocol";
import { CachedDataSource, type CachedStoreBridge } from "../../apps/client/src/data/cached";

describe("offline cold-start cached queued messages", () => {
  test("CachedDataSource.thread projects locally persisted pending/waiting user_message rows in queue order with files and refs", async () => {
    const blob = b64u(new Uint8Array(32).fill(7));
    const fileKey = b64u(new Uint8Array(32).fill(9));
    const timelineCalls: unknown[][] = [];
    const storedRows = [
      {
        threadId: "thr_offline", epoch: 0, seq: 1, itemId: "itm_thread",
        item: { item: "itm_thread", kind: "thread", status: "completed", ts: 100, data: { title: "离线线程", runtime: "codex", project: { path: "/work/demo" } } },
      },
      {
        threadId: "thr_offline", epoch: 0, seq: 2, itemId: "itm_sent",
        item: { item: "itm_sent", kind: "user_message", status: "completed", ts: 110, data: { text: "已发送消息" } },
      },
      {
        threadId: "thr_offline", epoch: 0, seq: 3, itemId: "itm_q2",
        item: { item: "itm_q2", kind: "user_message", status: "waiting", ts: 120, data: { text: "第二条离线排队", queue: { position: 2 } } },
      },
      {
        threadId: "thr_offline", epoch: 0, seq: 4, itemId: "itm_q1",
        item: {
          item: "itm_q1", kind: "user_message", status: "pending", ts: 115,
          data: {
            text: "第一条离线排队",
            queue: { position: 1 },
            attachments: [{ id: "att_1", name: "trace.log", size: 512, blob, fileKey, mime: "text/plain" }],
            refs: [{ ref: "ref_1", label: "src/app.ts:10" }],
          },
        },
      },
    ];
    const bridge: CachedStoreBridge = {
      listThreads: async () => [{
        id: "thr_offline", machineId: "dev_mac", projectId: "prj_demo", archived: false,
        header: { title: "离线线程", data: { runtime: "codex", project: { path: "/work/demo" } } },
      }],
      timeline: async (id, before, limit, visibleOnly) => {
        timelineCalls.push([id, before, limit, visibleOnly]);
        if (visibleOnly) return storedRows.filter(r => r.item.kind === "user_message" && r.item.status === "completed");
        return storedRows;
      },
      timelineAfter: async () => [],
      timelineAround: async () => null,
      search: async () => [],
      searchThread: async () => [],
    };

    const source = await CachedDataSource.open(bridge);
    const snap = await source.thread("thr_offline");
    expect(snap.queued).toHaveLength(2);
    expect(snap.queued[0]).toMatchObject({
      id: "itm_q1",
      text: "第一条离线排队",
      files: [{ name: "trace.log", size: "512 B", attachmentId: "att_1", mime: "text/plain" }],
      refs: [{ ref: "ref_1", label: "引用" }],
    });
    expect(snap.queued[1]).toMatchObject({ id: "itm_q2", text: "第二条离线排队" });
    // Cold-start lookup explicitly requests unfiltered rows (visibleOnly = false).
    expect(timelineCalls).toContainEqual(["thr_offline", null, 200, false]);
  });

  test("CachedDataSource.thread reverses descending timeline pages to ascending order (matching online) and scans past 3,200 records without dropping old queued items", async () => {
    // 3,500 records across 18 descending pages (seq 3500 down to 1):
    // - Two queued items at seq 1 and seq 2 with NO queue.position (tie-broken by ascending timeline order!)
    // - One queued item at seq 3499 with queue.position 10.
    const total = 3_500;
    const allDescending = Array.from({ length: total }, (_, idx) => {
      const seq = total - idx;
      if (seq === 1) {
        return {
          threadId: "thr_deep", epoch: 0, seq, itemId: "itm_q_oldest",
          item: { item: "itm_q_oldest", kind: "user_message", status: "pending", ts: 100, data: { text: "最早排队" } },
        };
      }
      if (seq === 2) {
        return {
          threadId: "thr_deep", epoch: 0, seq, itemId: "itm_q_second",
          item: { item: "itm_q_second", kind: "user_message", status: "waiting", ts: 200, data: { text: "次早排队" } },
        };
      }
      if (seq === 3499) {
        return {
          threadId: "thr_deep", epoch: 0, seq, itemId: "itm_q_tail",
          item: { item: "itm_q_tail", kind: "user_message", status: "pending", ts: 300, data: { text: "尾部排队", queue: { position: 10 } } },
        };
      }
      return {
        threadId: "thr_deep", epoch: 0, seq, itemId: `itm_msg_${seq}`,
        item: { item: `itm_msg_${seq}`, kind: "assistant_message", status: "completed", ts: seq, data: { text: "ok" } },
      };
    });

    const bridge: CachedStoreBridge = {
      listThreads: async () => [{
        id: "thr_deep", machineId: "dev_mac", projectId: "prj_demo", archived: false,
        header: { title: "长离线线程", data: { runtime: "codex", project: { path: "/work/demo" } } },
      }],
      timeline: async (_id, before, limit) => {
        const start = before ? allDescending.findIndex(r => r.seq < before.seq) : 0;
        if (start < 0) return [];
        return allDescending.slice(start, start + limit);
      },
      timelineAfter: async () => [],
      timelineAround: async () => null,
      search: async () => [],
      searchThread: async () => [],
    };

    const source = await CachedDataSource.open(bridge);
    const snap = await source.thread("thr_deep");
    // Must find old queued items beyond record 3,200 AND preserve ascending tie-break order (itm_q_oldest before itm_q_second)!
    expect(snap.queued.map(q => q.id)).toEqual(["itm_q_oldest", "itm_q_second", "itm_q_tail"]);
  });
});
