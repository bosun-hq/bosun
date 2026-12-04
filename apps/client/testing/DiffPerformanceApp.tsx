import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { SIGN_DIFF } from "../src/data/fixtures";
import { createStore } from "../src/store";
import { DiffReview } from "../src/ui/DiffReview";

// Repeat the existing themed fixture without reusing line keys. Each group retains
// its syntax spans, word highlights, two unpaired additions and one plain-text row.
const lines = Array.from({ length: 250 }, (_, group) => SIGN_DIFF.lines.map((line) => ({
  ...line,
  oldLine: line.oldLine === undefined ? undefined : line.oldLine + group * 5,
  newLine: line.newLine === undefined ? undefined : line.newLine + group * 7,
  text: line.text?.replace("verified", `verified-${String(group).padStart(3, "0")}`),
}))).flat();
if (lines.length !== 2_000) throw new Error(`Expected 2,000 diff rows, got ${lines.length}`);

mount(() => (
  <View class="flex-1 flex-row bg-surface">
    <DiffReview
      store={createStore(new FakeDataSource())}
      review={{
        id: "diff-performance",
        target: { subtaskId: "fixture", label: "Fixture", runtime: "Codex" },
        diff: { file: SIGN_DIFF.file, header: "@@ -88,1250 +88,1750 @@", lines },
      }}
    />
  </View>
));
