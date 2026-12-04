import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import type { ReferenceInput } from "../src/data/types";
import { createStore } from "../src/store";
import { Composer } from "../src/ui/Composer";
import { Button } from "../src/ui/kit";
import { ReferencePreview } from "../src/ui/References";
import { TimelineRow } from "../src/ui/Timeline";

const command = { item: "itm_output", kind: "command", status: "completed", ts: 1,
  data: { command: { shell: "fixture checks" }, output: "first\r\nselected\r\npartial", outputTruncated: true } } as const;
const message = { kind: "user" as const, id: "msg_fixture", md: "before\u00a0🐟 quoted after" };
const formatted = { kind: "user" as const, id: "msg_formatted", md: "**selec**ted text\n\nselected text" };
const source = Object.assign(new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, timelineItem(command)!, message, formatted] : items,
}), {
  async previewTimelineReference(thread: string, binding: { item: string }) {
    if (thread !== "t-pay") throw new Error("Unexpected thread");
    if (binding.item === formatted.id) return { type: "message_text" as const, text: formatted.md };
    if (binding.item === command.item) return { type: "terminal" as const, text: command.data.output, truncated: true };
    throw new Error("Unexpected source");
  },
  async createReference(thread: string, input: ReferenceInput) {
    if (thread !== "t-pay" || input.type === "image" || input.source?.sourceSeq === undefined) throw new Error("Missing source");
    if (input.type === "terminal" && input.source.item === command.item && input.range.join(",") === "2,2") {
      return { ref: "ref_output", label: "终端输出 L2", thread };
    }
    if (input.type === "message_text" && input.source.item === message.id && input.selection?.join(",") === "10,16") {
      return { ref: "ref_message", label: "quoted", thread };
    }
    if (input.type === "message_text" && input.source.item === message.id && input.selection?.join(",") === "6,7" && input.text === "\u00a0") {
      return { ref: "ref_whitespace", label: "消息选区", thread };
    }
    if (input.type === "message_text" && input.source.item === formatted.id && input.selection?.join(",") === "2,7") {
      return { ref: "ref_formatted", label: "selec", thread };
    }
    throw new Error("Unexpected selection");
  },
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 gap-2 p-4">
      <Each of={store.items().filter(row => row.id === command.item || row.id === message.id || row.id === formatted.id)} key={row => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
      <Button label="Select fixture message text" onPress={() => store.selectMessageText(message.id, "quoted")} />
      <Button label="Select whitespace" onPress={() => store.selectMessageText(message.id, "\u00a0")} />
      <Button label="Select formatted text" onPress={() => store.selectMessageText(formatted.id, "selected text")} />
      <Button label="Select raw text" onPress={() => store.selectMessageText(formatted.id, "selec", { start: 2 })} />
      <Button label="Disconnect fixture" onPress={() => source.setConnection("offline")} />
      <ReferencePreview store={store} />
      <Composer store={store} />
    </View>
  );
});
