// Streams a synthetic Markdown answer with tables, lists and six fenced languages through the real thread page.
// The chunks cut across words, rows and fences so the test can count which blocks are rebuilt.
import { mount, signal, Text, View } from "nsh";
import type { DataEvent } from "../src/data/types";
import { createStore } from "../src/store";
import { makes } from "../src/ui/makes";
import { Button } from "../src/ui/kit";
import { ThreadView } from "../src/ui/ThreadView";
import { FakeDataSource } from "../testing/fixtures/fake";

makes.on = true;
const ID = "real-md";
const answer = [
  "# A small project check",
  "The sample project has a command-line entry point, a parser, and a documentation page. The checks below use fixtures so each command can be repeated with the same input. Each example is independent and can run without network access.",
  "",
  "| File | Purpose | Check |",
  "| --- | --- | --- |",
  "| `src/main.ts` | Reads the fixture and prints a summary | Run the command with `--quiet` |",
  "| `src/parse.ts` | Parses the structured input | Pass an empty array and a complete record |",
  "| `docs/setup.md` | Documents the expected fields | Verify the heading and the option names |",
  "",
  "Start with the smallest input that reaches each branch:",
  "",
  "1. A missing file should report its path and return early.",
  "2. An empty file should produce a summary with no rows.",
  "3. A complete input should preserve the order of the rows.",
  "",
  "### TypeScript",
  "```ts",
  "type Entry = { name: string; count: number };",
  "const summarise = (entries: Entry[]) => entries.map(({ name, count }) => `${name}: ${count}`);",
  "console.log(summarise([{ name: \"sample\", count: 2 }]));",
  "```",
  "",
  "### Python",
  "```python",
  "from pathlib import Path",
  "",
  "def read_fixture(path: Path) -> list[str]:",
  "    return path.read_text(encoding=\"utf-8\").splitlines()",
  "```",
  "",
  "### Rust",
  "```rust",
  "fn count_nonempty(lines: &[&str]) -> usize {",
  "    lines.iter().filter(|line| !line.trim().is_empty()).count()",
  "}",
  "```",
  "",
  "### JSON",
  "```json",
  "{",
  "  \"name\": \"sample\",",
  "  \"entries\": [{ \"name\": \"first\", \"count\": 2 }, { \"name\": \"second\", \"count\": 3 }]",
  "}",
  "```",
  "",
  "### Shell",
  "```sh",
  "printf '%s\\n' 'fixture summary' \"entries: 2\"",
  "```",
  "",
  "### SQL",
  "```sql",
  "SELECT name, count FROM fixture_entries ORDER BY position;",
  "```",
  "",
  "The fixture is finished once the same checks pass twice. Keep the example input and its expected output together so a future reader can repeat the comparison.",
].join("\n");
export const CHUNK = 37;
const chunks = Array.from({ length: Math.ceil(answer.length / CHUNK) }, (_, i) => answer.slice(i * CHUNK, (i + 1) * CHUNK));

class StreamSource extends FakeDataSource {
  private observers = new Set<(event: DataEvent) => void>();
  override subscribe(observer: (event: DataEvent) => void) {
    const stop = super.subscribe(observer);
    this.observers.add(observer);
    return () => { this.observers.delete(observer); stop(); };
  }
  publish(event: DataEvent) { for (const observer of this.observers) observer(event); }
  emitItem(md: string, streaming: boolean, seq: number) {
    this.publish({ type: "item", threadId: "t-pay", item: { kind: "assistant", id: ID, md, streaming }, seq,
      position: { epoch: 0, seq, firstEpoch: 0, firstSeq: 100, itemId: ID } });
  }
  delta(text: string) { this.publish({ type: "delta", threadId: "t-pay", itemId: ID, text }); }
}

mount(() => {
  const source = new StreamSource({ timelineFixture: (thread, items) => thread === "t-pay" ? items.slice(0, 1) : items });
  const store = createStore(source);
  const ready = signal(false);
  const next = signal(0);
  const shown = signal("{}");
  void store.load().then(() => ready.set(true));
  const chunk = () => {
    if (next() === 0) source.emitItem("", true, 100);
    if (next() < chunks.length) source.delta(chunks[next()]!);
    next.update((n) => n + 1);
  };
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-2 px-6 py-2">
      <Button testID="chunk" label="下一段" disabled={!ready()} onPress={chunk} />
      <Button testID="finish" label="完成" onPress={() => source.emitItem(answer, false, 101)} />
      <Button testID="snapshot" label="记录" onPress={() => shown.set(JSON.stringify(makes.counts))} />
      <Text testID="makes" class="text-xs">{shown()}</Text>
      <Text testID="count" class="text-xs">{`chunks:${chunks.length}`}</Text>
    </View>
    <ThreadView store={store} />
  </View>;
});
