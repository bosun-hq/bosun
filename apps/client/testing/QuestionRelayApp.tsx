// Test app for QuestionRelay.test.tsx: one question card of the fake source's t-sign thread, rebuilt from a record a writer that
// relays questions would write (protocol §10.5, Questions), over signed command stubs. Synthetic fixtures only.
//   phone=1           the iPhone card instead of the desktop one
//   state=declined    the card as re-written after a decline
//   state=follow_up   the read-only record that is replied to with a new message
//   refuse=1          the writer refuses every answer with `invalid_answer`
// Every signed command is printed in `fixture-calls`.
import { host, mount, Scroll, signal, Text, View } from "nsh";
import type { CommandActions } from "../src/commands/types";
import { timelineItem } from "../src/data/record-view";
import type { QuestionItem } from "../src/data/types";
import { createStore } from "../src/store";
import { QuestionCard } from "../src/ui/cards/QuestionCard";
import { MobileQuestionCard } from "../src/ui/mobile/cards/QuestionCard";
import { FakeDataSource } from "./fixtures/fake";

const params = host.params as Record<string, string | undefined>;
const options = (...labels: string[]) => labels.map(label => ({ label }));
const questions = [
  { id: "q1", header: "", prompt: "部署到哪个环境？", multiSelect: false, allowOther: true, options: options("staging", "prod") },
  { id: "q2", header: "", prompt: "要跑哪些检查？", multiSelect: true, allowOther: true, options: options("单元测试", "类型检查") },
];
const state = params.state === "declined" ? { status: "declined", data: { declinable: true, bind: "bind" } }
  : params.state === "follow_up" ? { status: "completed", data: { delivery: "follow_up" } }
  : { status: "waiting", data: { declinable: true, bind: "bind" } };
const card = timelineItem({
  item: "sign-q1", kind: "question", status: state.status, ts: 1,
  data: { request: "qst_fixture", questions, answer: null, runtimeGen: "gen_fixture", ...state.data },
} as never)!;

mount(() => {
  const calls = signal<string[]>([]);
  const called = (line: string) => calls.set([...calls(), line]);
  const commandActions = {
    async answer(thread: string, item: string, answer: Record<string, { selected: string[] }>) {
      called(`answer ${thread} ${item} ${Object.entries(answer).map(([id, value]) => `${id}=${value.selected.join(",")}`).join(" ")}`);
      if (params.refuse === "1") throw Object.assign(new Error("refused"), { code: "invalid_answer" });
    },
    async declineQuestion(thread: string, item: string) { called(`decline ${thread} ${item}`); },
  } as unknown as CommandActions;
  const source = Object.assign(new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread !== "t-sign" ? items : items.map(item => item.id === card.id ? card : item),
  }), { commandActions });
  const store = createStore(source);
  void store.load().then(() => store.select("t-sign"));
  const shown = () => store.displayItems().find((item): item is QuestionItem => item.kind === "question" && item.id === card.id);
  return (
    <View class="min-h-0 flex-1 bg-background">
      <Scroll testID="cards" class="min-h-0 flex-1" contentClass="gap-3 px-4 py-4">
        <If when={shown()}>
          {(item) => params.phone === "1"
            ? <MobileQuestionCard item={item} store={store} />
            : <QuestionCard item={item} store={store} />}
        </If>
      </Scroll>
      <Text testID="fixture-calls" class="text-[10px]">{calls().join("|")}</Text>
    </View>
  );
});
