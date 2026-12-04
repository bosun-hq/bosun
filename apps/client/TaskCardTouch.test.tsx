// The touch handlers of a card (ui/kit.tsx TaskCard): the header hears every touch on it; the body hears a touch only when it lands
// on the body itself (its blank strips), never when it lands on a text, a button or a field inside it. Touch handlers bubble, so the
// negative direction is the one that matters: a touch on a control must not run the card's focus. `app.drag` puts a finger on the
// middle of what the selector names, as the test API documents. Headless: `nsh test TaskCardTouch.test.tsx`.
import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./testing/TaskCardTouchApp.tsx", { platform: "macos", width: 600, height: 600, clock: {} });
  await app.waitFor("id:count");
  return app;
};
const count = (app: Awaited<ReturnType<typeof start>>) => app.texts().find((text) => text.startsWith("blank:")) ?? "";
const tiny = { x: 0, y: 0 } as const;

test("a touch on the blank body of a card is the card's own", async () => {
  const app = await start();
  expect(count(app)).toBe("blank:0 header:0");
  await app.drag("id:body:empty", tiny);
  await app.waitUntil(() => count(app) === "blank:1 header:0");
});

test("a touch on a text, a button or a field in the body is not (the dangerous direction)", async () => {
  const app = await start();
  for (const target of ["id:body-text", "id:body-button", "id:body-field"]) {
    await app.drag(target, tiny);
    await app.wait(100);
    expect(count(app)).toBe("blank:0 header:0");
  }
});

test("a touch on the header is the card's own, on either card", async () => {
  const app = await start();
  await app.drag("id:title:empty", tiny);
  await app.drag("id:title:full", tiny);
  await app.waitUntil(() => count(app) === "blank:0 header:2");
});
