// For ThreadMenu.test.tsx, ThreadListBasics.test.tsx and SettingsProjects.test.tsx: the production app shell over a fake
// source whose archive, pin, title, read-position, delete and project-removal ports are scripted by `host.params`.
// Synthetic fixtures only.
//   noarchive  the source has no metadata edit port at all: no archive, pin or title (no menu unless `delete` is also set)
//   unread     t-web has a completed result at 0:3 that no device has read; t-sign's result at 0:5 is read (readUpTo 0:5)
//   imported=1 with `unread`, t-web is imported history (no 新结果, no rename)
//   delete     the source has a delete port; its value is the outcome (deleted | busy | offline | unknown), and `delete=busy-once`
//              answers busy the first time and deleted afterwards
//   cap        which machines advertise `threadDeletion: true` in their signed inventory: `all` (default), `none`, or a machine
//              id (`cap=dev-vm`). The menu draws 删除线程 only for a thread whose writer machine advertises it.
//   service    `service=0`: the account service did not advertise `threadDelete` in its welcome
//   tombstone  after load, a verified `thread_deleted` tombstone for t-sign arrives (as if another client deleted it)
//   fail       every metadata edit (archive, pin, title) is refused with `backpressure`
//   offline    the connection is not `connected` once loaded
//   echo=0     the relay never returns the signed edit (the thread must not move on its own)
//   unknown=1  the edit is reported as not confirmed (`metadata-outcome-unknown`) and never echoes
// Every call is printed in `fixture-calls`.
import { host, mount, signal, Text, View } from "nsh";
import { ProtocolError } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { DataEvent, ThreadIndexEntry, ThreadMetadata, ThreadSummary } from "../src/data/types";
import type { ThreadDeleteOutcome } from "../src/data/thread-actions";
import type { ProjectSource } from "../src/data/projects";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";

/** A time after the store began tracking unread results. */
const AFTER_TRACKING = Date.now() + 60_000;

class Source extends FakeDataSource {
  private observers = new Set<(event: DataEvent) => void>();
  readonly archived = new Map<string, boolean>();
  /** The verified metadata the relay has returned so far, by thread: each echo carries all of it, as the projection does. */
  readonly meta = new Map<string, ThreadMetadata>();
  /** `unread`: the log positions a live source projects (the latest completed result, and the verified read position). */
  private positions<T extends ThreadSummary>(t: T): T {
    if (!host.params.unread) return t;
    // Changed after this device began tracking unread results, so a never-read result counts as new.
    if (t.id === "t-web") return { ...t, updatedAt: AFTER_TRACKING, resultAt: { epoch: 0, seq: 3 }, ...(host.params.imported && { imported: null }) };
    if (t.id === "t-sign") return { ...t, resultAt: { epoch: 0, seq: 5 }, readUpTo: { epoch: 0, seq: 5 } };
    return t;
  }
  override async threads(): Promise<ThreadIndexEntry[]> {
    return (await super.threads()).map((t) => this.positions(t));
  }
  override async thread(id: string) {
    const snapshot = await super.thread(id);
    return { ...snapshot, summary: this.positions(snapshot.summary) };
  }
  override async machines() {
    const cap = String(host.params.cap ?? "all");
    const fork = host.params.fork === "1";
    return (await super.machines()).map(machine => ({
      ...(cap === "all" || cap === machine.id ? { ...machine, threadDeletion: true as const } : machine),
      ...(fork ? { threadFork: true as const } : {}),
    }));
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.observers.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.observers.delete(listener); stop(); };
  }
  report(event: DataEvent) {
    for (const observer of this.observers) observer(event);
  }
  /** What the relay returns once the signed edit is accepted: the verified value, as a `thread-meta` event. */
  echo(thread: string, archived: boolean) {
    this.archived.set(thread, archived);
    this.echoMeta(thread, { archived });
  }
  echoMeta(thread: string, fields: ThreadMetadata) {
    const metadata = { ...this.meta.get(thread), ...fields };
    this.meta.set(thread, metadata);
    for (const observer of this.observers) observer({ type: "thread-meta", threadId: thread, metadata });
  }
}

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  const fake = new Source({
    connectDelayMs: 0,
    ...(host.params.fork === "1" ? {
      timelineFixture: (thread, items) => {
        if (thread !== "t-sign") return items;
        const withRun = items.map((it) =>
          (it.kind === "user" || it.kind === "assistant") && !it.run ? { ...it, run: "run-forkable" } : it,
        );
        return host.params.forkTail === "1"
          ? [...withRun, { id: "tail-failed", kind: "user" as const, md: "未发送的尾消息", failed: true }]
          : withRun;
      },
    } : {}),
  });
  let deletes = 0;
  const source = Object.assign(fake, {
    ...(host.params.noarchive ? {} : {
      async setThreadArchived(thread: string, archived: boolean) {
        record(`archive ${thread} ${archived}`);
        if (host.params.fail) throw new ProtocolError("backpressure", "outbox full thr_secret");
        // `unknown=1`: the relay's refusal or a lost receipt: the edit is reported as not confirmed and never echoes.
        // It arrives from the relay after the edit was queued, never inside the call.
        if (host.params.unknown) setTimeout(() => fake.report({ type: "metadata-outcome-unknown", threadId: thread, digest: "digest" }), 50);
        else if (host.params.echo !== "0") fake.echo(thread, archived);
      },
      async setThreadPinned(thread: string, pinned: boolean) {
        record(`pin ${thread} ${pinned}`);
        if (host.params.fail) throw new ProtocolError("backpressure", "outbox full thr_secret");
        if (host.params.unknown) setTimeout(() => fake.report({ type: "metadata-outcome-unknown", threadId: thread, digest: "digest" }), 50);
        else if (host.params.echo !== "0") setTimeout(() => fake.echoMeta(thread, { pinned }), 20);
      },
      async setThreadTitle(thread: string, title: string) {
        record(`title ${thread} ${title}`);
        if (host.params.fail) throw new ProtocolError("backpressure", "outbox full thr_secret");
        if (host.params.echo !== "0") setTimeout(() => fake.echoMeta(thread, { title }), 20);
      },
    }),
    async setThreadReadUpTo(thread: string, position: { epoch: number; seq: number }) {
      record(`read ${thread} ${position.epoch}:${position.seq}`);
      setTimeout(() => fake.echoMeta(thread, { readUpTo: position }), 20);
    },
    ...(host.params.fork === "1" ? {
      threadFork: {
        preview: async (_thread: string, itemId: string) => ({ kept: 2, excerpt: `preview:${itemId}`, reattach: [], draft: "" }),
        fork: async () => ({ ok: true as const, threadId: "t-forked" }),
        settle: async () => ({ ok: true as const }),
      },
    } : {}),
    ...(host.params.delete ? {
      async deleteThread(thread: string): Promise<ThreadDeleteOutcome> {
        record(`delete ${thread}`);
        deletes += 1;
        const outcome = String(host.params.delete);
        if (outcome === "busy-once") return deletes === 1 ? { kind: "busy" } : { kind: "deleted" };
        return { kind: outcome } as ThreadDeleteOutcome;
      },
    } : {}),
  });
  if (host.params.service === "0") Object.assign(source, { accountThreadDeletion: () => false });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = { projects: async () => [] };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <If when={host.params.tombstone}>
        <View role="button" testID="send-tombstone" onPress={() => fake.report({ type: "thread-deleted", threadId: "t-sign" })} class="absolute bottom-0 right-8 bg-surface px-1">
          <Text class="text-[10px]">tombstone</Text>
        </View>
      </If>
      <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
      <If when={host.params.offline}>
        <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
          <Text class="text-[10px]">offline</Text>
        </View>
      </If>
    </View>
  );
});
