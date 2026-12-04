// 跳过 on a question card is drawn only for a source that can skip. The live source (SignedCommandDataSource, what LiveSession hands the
// window) has no skip command to sign, so the card must not offer a button whose press does nothing. Both cards gate on the store's
// `canSkipQuestion`, which asks the source; apps/client is ignored by `bun test`, so the decision is run here against the real class.
import { expect, test } from "bun:test";
import { SignedCommandDataSource } from "../../apps/client/src/commands/data-source.ts";
import { canSkipQuestion } from "../../apps/client/src/data/question-skip.ts";

const text = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url)).text();

test("the live signed source cannot skip a question, so it is not offered one", () => {
  const data = new SignedCommandDataSource({} as never, {} as never, {} as never);
  expect((data as { answerQuestion?: unknown }).answerQuestion).toBeUndefined();
  expect(canSkipQuestion(data as never)).toBe(false);
});

test("a source that implements the skip is offered it", () => {
  expect(canSkipQuestion({ answerQuestion: async () => {} })).toBe(true);
});

test("the desktop and the phone card draw 跳过 only through the store's answer", async () => {
  for (const path of ["apps/client/src/ui/cards/QuestionCard.tsx", "apps/client/src/ui/mobile/cards/QuestionCard.tsx"]) {
    const card = await text(path);
    expect(card).toMatch(/<If when=\{!props\.onAnswer && s\.canSkipQuestion\(\) && \(n\(\) === 1 \|\| last\(\)\)\}>\s*<(Card)?Button testID=\{`skip:\$\{id\(\)\}`\}/);
  }
  expect(await text("apps/client/src/store.ts")).toContain("canSkipQuestion: () => canSkipQuestion(source)");
});
