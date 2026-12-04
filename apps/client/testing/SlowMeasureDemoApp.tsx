// Test app for PressGuardCards.test.tsx: the demo desktop with a slow measure under every decision guard (300 ms, so the press-time
// measure window is wide open) and a count of the commands the cards sent: `sent:N` (answers, plan reviews, secrets).
import { mount, signal, Text, View } from "nsh";
import { Desktop } from "../Desktop";
import type { QuestionAnswer, SecretDelivery } from "../src/data/types";
import { guardTest } from "../src/ui/decisionGuard";
import { FakeDataSource } from "./fixtures/fake";
import { FakePreviews } from "./fixtures/prPanelPreviews";
import { FakeProjectSource } from "./fixtures/projects";

const sent = signal(0);
class Counting extends FakeDataSource {
  override async answerQuestion(threadId: string, itemId: string, answer: QuestionAnswer | null) { sent.update((n) => n + 1); return super.answerQuestion(threadId, itemId, answer); }
  override async reviewPlan(threadId: string, itemId: string, decision: { start: true; mode: string } | { start: false; feedback: string }) { sent.update((n) => n + 1); return super.reviewPlan(threadId, itemId, decision); }
  override async provideSecret(threadId: string, itemId: string, value: string, delivery: SecretDelivery) { sent.update((n) => n + 1); return super.provideSecret(threadId, itemId, value, delivery); }
}
guardTest.measure = (view) => new Promise((resolve) => setTimeout(() => resolve(view.measure()), 300));

mount(() => (
  <View class="flex-1">
    <Desktop fixture source={new Counting({ githubPreviews: new FakePreviews() })} projectSource={new FakeProjectSource()} />
    <View class="absolute bottom-1 left-1"><Text testID="probe-sent" class="text-[10px]">{`sent:${sent()}`}</Text></View>
  </View>
));
