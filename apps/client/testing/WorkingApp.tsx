// For WorkingIndicator.test.tsx: the app shell on a fake source whose send waits for a probe button,
// the way a relay round trip does, plus probes that deliver the accepted record, the run and the first
// token. No native `bosun/*` module, so it runs headless.
import { host, keymap, mount, platform, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import type { DataEvent, PendingAttachment, ReferenceLink, ReplyTarget } from "../src/data/types";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { createStore } from "../src/store";

const item = "msg_app_queue";
const queueImagePng = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const files: PendingAttachment[] = [
  { id: "queue-note", name: "queue-note.txt", kind: "file", bytes: 7, mime: "text/plain", status: "encrypted" },
  { id: "queue-image", name: "queue-image.png", kind: "image", bytes: queueImagePng.length, mime: "image/png", status: "encrypted" },
];
const refs: ReferenceLink[] = [{ ref: "ref_queue_fixture", label: "Queue reference" }];

class Source extends FakeDataSource {
  private heard = new Set<(event: DataEvent) => void>();
  held?: { text: string; resolve: () => void; reject: (error: Error) => void };
  confirmQueue?: () => void;
  readonly imageReads = signal(0);
  /** Every store on the source hears it (the shell may open more than one). */
  notify = (event: DataEvent) => { for (const listener of this.heard) listener(event); };
  override subscribe(listener: (event: DataEvent) => void) {
    this.heard.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.heard.delete(listener); stop(); };
  }
  override sendMessage(_thread: string, text: string, _a?: PendingAttachment[], _r?: unknown, prepared?: (item: string) => void) {
    prepared?.("msg_app_1");
    return new Promise<void>((resolve, reject) => { this.held = { text, resolve, reject }; });
  }
  override queue(_thread: string, _text: string, _reply?: ReplyTarget, _files?: PendingAttachment[], _refs?: ReferenceLink[], prepared?: (item: string) => void) {
    prepared?.(item);
    return new Promise<void>(resolve => { this.confirmQueue = resolve; });
  }
  override async editQueued(thread: string, id: string, text: string) {
    if (host.params.queueMotion) throw new Error("refused");
    return super.editQueued(thread, id, text);
  }
  async readAttachment(thread: string, message: string, id: string) {
    if (thread !== "t-sync" || message !== item) throw new Error("Unknown queued attachment");
    if (id === "queue-note") return { name: files[0]!.name, mime: "text/plain", bytes: new TextEncoder().encode("Verified queue text") };
    if (id === "queue-image") {
      this.imageReads.update((count) => count + 1);
      return { name: files[1]!.name, mime: "image/png", bytes: queueImagePng };
    }
    throw new Error("Unknown queued attachment");
  }
}

function Probes() {
  const source = new Source({ connectDelayMs: 0 });
  const store = createStore(source);
  const projects = new FakeProjectSource();
  // A thread with nothing waiting on the person (the default one has approvals pending).
  void store.load().then(() => store.select("t-sync"));
  let seq = 5000;
  if (host.params.queueMotion) {
    const change = (show: boolean) => {
      const threadId = store.selectedId()!;
      if (!store.working()) source.notify({ type: "turn", threadId, run: "run_app_queue", seq: ++seq });
      source.notify({ type: "queue", threadId, seq: ++seq, queued: [
        ...(show ? [{ id: item, text: "队列原文" }] : []), { id: "second", text: "另一条" },
      ] });
    };
    keymap.bind({ f6: () => change(true), f7: () => change(false) }, { when: "always" });
  }
  const emit = async (build: (thread: string) => DataEvent["type"] extends never ? never : object) => {
    const thread = store.selectedId()!;
    const [latest] = await source.timeline(thread, 1);
    const position = { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 + seq - 5000 };
    seq++;
    source.notify?.({ ...(build(thread) as object), threadId: thread, position, seq } as never);
  };
  const press = (name: string, run: () => void | Promise<void>) => (
    <View role="button" testID={name} onPress={() => void run()} class="bg-surface px-1"><Text class="text-[10px]">{name}</Text></View>
  );
  return (
    <View class="flex-1">
      {platform.os === "ios" ? <MobileShell store={store} projectSource={projects} /> : <AppShell store={store} projectSource={projects} />}
      <View class={`flex-row flex-wrap gap-2 ${platform.os === "ios" ? "px-1" : "absolute bottom-1 left-1 right-1"}`}>
        {press("probe-accept", async () => {
          const held = source.held;
          if (!held) return;
          await emit(() => ({ type: "item", item: { kind: "user", id: "msg_app_1", md: held.text, meta: "来自这台 Mac · 10:02" } }));
          held.resolve();
          source.notify?.({ type: "turn", threadId: store.selectedId()!, run: "run_app", seq: ++seq });
        })}
        {press("probe-fail", () => source.held?.reject(new Error("relay refused")))}
        {press("probe-token", () => emit(() => ({ type: "item", item: { kind: "assistant", id: "reply_app", md: "我看一下", streaming: true } })))}
        {press("probe-end", async () => {
          await emit(() => ({ type: "item", item: { kind: "assistant", id: "reply_app", md: "我看一下仓库。", streaming: false } }));
          source.notify?.({ type: "turn", threadId: store.selectedId()!, run: null, seq: ++seq });
        })}
        {press("probe-queue-payload", async () => {
          const threadId = store.selectedId()!;
          source.notify({ type: "turn", threadId, run: "run_app_queue", seq: ++seq });
          await store.addAttachments(files);
          store.quotes.set(refs.map(ref => ({ ...ref, id: ref.ref })));
          await store.submitAlternate("");
        })}
        {press("probe-queue-confirm", () => {
          const threadId = store.selectedId()!;
          source.notify({ type: "queue", threadId, seq: ++seq, queued: [{ id: item, text: "", refs,
            files: files.map(file => ({ name: file.name, size: `${file.bytes} B`, bytes: file.bytes, mime: file.mime, attachmentId: file.id })),
          }] });
          source.confirmQueue?.();
        })}
        {press("probe-queue-open-image", () => void store.openAttachment(item, "queue-image"))}
        <Text testID="probe-queue-image-reads" class="text-[10px]">{`queue-image-reads:${source.imageReads()}`}</Text>
      </View>
    </View>
  );
}

mount(() => <Probes />);
