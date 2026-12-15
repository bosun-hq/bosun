// Exercise a generated portrait taller than the timeline viewport without touching user data.
import { cleanup, host, mount, signal, Text, View } from "nsh";
import { ProtocolError, type RecordBody } from "@bosun/protocol";
import { createDesktopStore, Desktop } from "../Desktop";
import { toolCallRow } from "../src/data/record-rows";
import { absentLocalMachine, createWriterLocalSessionGate, type LocalOnlySession } from "../src/enrollment/local-mode";
import { FakeDataSource } from "./fixtures/fake";

// One-bit 176×548 PNG.
const portrait = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAALAAAAIkAQAAAACWpJyPAAAAO0lEQVR4nO3IQREAAAwCIEvav4oFlmAHT9JTtNZaa6211lprrbXWWmuttdZaa6211lprrbXWWmutP/QAlYij2sDgaQAAAAAASUVORK5CYII="),
  (byte) => byte.charCodeAt(0),
);
const status = host.params.status === "running" || host.params.status === "failed" ? host.params.status : "completed";
const coldStart = host.params.coldStart === "1";
const attachment = {
  id: "att-portrait", name: "portrait.png", mime: "image/png", size: portrait.length,
  width: 176, height: 548, blob: "A".repeat(43), fileKey: "A".repeat(43),
  ...(coldStart && { writerLocal: true }),
};
const generation = toolCallRow({
  item: "itm_portrait", ts: 1, kind: "tool_call", status,
  data: {
    server: "codex", name: "imageGeneration", input: { prompt: "Portrait preview fixture" },
    output: status === "failed" ? "Image provider unavailable" : "[image]",
    ...(status === "completed" && host.params.missing !== "1" && { attachments: [attachment] }),
  },
} as RecordBody);

mount(() => {
  const reads = signal(0);
  const writerReads = signal(0);
  const writer = createWriterLocalSessionGate();
  let finishOpen: (session: LocalOnlySession) => void = () => {};
  let finishAttachment: (bytes: Uint8Array) => void = () => {};
  if (coldStart) writer.track(new Promise(resolve => { finishOpen = resolve; }));
  const source = Object.assign(new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, original) => thread !== "t-media" ? original : [
      { kind: "assistant", id: "above-portrait", md: "Above the portrait", streaming: false },
      generation,
      ...Array.from({ length: 16 }, (_, i) => ({
        kind: "assistant" as const, id: `below-portrait-${i}`, md: `Below the portrait ${i + 1}.`, streaming: false,
      })),
    ],
  }), {
    async readAttachment(_thread: string, _item: string, _id: string, signal?: AbortSignal) {
      reads.update((count) => count + 1);
      if (host.params.retry === "1" && reads() === 1) throw new Error("Temporary attachment error");
      const bytes = coldStart ? await writer.read({
        account: "fixture-account", relay: "wss://example.test/ws", writer: "fixture-writer",
        reference: { size: portrait.length, blob: attachment.blob, fileKey: attachment.fileKey },
      }, signal ?? new AbortController().signal) : portrait;
      if (!bytes) throw new ProtocolError("attachment_writer_local", "仅保存在生成它的设备上");
      return { bytes, name: attachment.name, mime: attachment.mime };
    },
  });
  const store = createDesktopStore(source, { fixture: true });
  void store.load();
  cleanup(store.dispose);
  return (
    <View class="h-full w-full">
      <Text>{`Attachment reads: ${reads()}`}</Text>
      <If when={coldStart}>
        <Text>{`Writer reads: ${writerReads()}`}</Text>
        <View role="button" testID="open-local-session" onPress={() => finishOpen({
          kind: "local", source, localMachine: absentLocalMachine(), close() {},
          readWriterAttachment() {
            writerReads.update((count) => count + 1);
            return new Promise(resolve => { finishAttachment = resolve; });
          },
        })}><Text>Finish opening local session</Text></View>
        <View role="button" testID="bind-local-account" onPress={() => finishAttachment(portrait)}>
          <Text>Finish binding local account</Text>
        </View>
      </If>
      <Text>{store.viewport().last >= 17 ? "Last row in viewport" : "Last row outside viewport"}</Text>
      <Desktop fixture source={source} store={store} />
    </View>
  );
});
