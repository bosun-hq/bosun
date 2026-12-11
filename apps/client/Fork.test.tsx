// Thread fork (docs/protocol.md): message actions only with the writer's capability, the sheet's copy, what is signed, and
// the uncertain-seed card's two choices.
import { expect, open, test } from "nsh/test";
import { FORK_COPY } from "./src/data/thread-fork";

const desktop = (params?: Record<string, string>) =>
  open("./testing/ForkApp.tsx", { platform: "macos", width: 960, height: 900, clock: {}, host: params ? { params } : undefined });
const phone = () => open("./testing/ForkApp.tsx", { platform: "ios", width: 390, height: 844, clock: {}, host: { params: { phone: "1" } } });

test("a writer without threadFork offers no fork action", async () => {
  const app = await desktop({ old: "1" });
  await app.waitFor("id:msg-actions:msg-u1");
  expect(app.shows("id:msg-fork:msg-a1")).toBe(false);
  expect(app.shows("id:msg-restart:msg-u1")).toBe(false);
  app.dispose();
});

test("desktop: a reply forks, a first message also starts over, and the sheet says what a fork keeps", async () => {
  const app = await desktop();
  await app.waitFor("id:msg-fork:msg-a1");
  expect(app.shows("id:msg-restart:msg-a1")).toBe(false);
  expect(app.shows("id:msg-restart:msg-u2")).toBe(true);
  await app.press("id:msg-restart:msg-u2");
  await app.waitFor("id:fork-confirm");
  await app.waitFor("id:fork-kept");
  const texts = app.texts().join("\n");
  for (const line of [FORK_COPY.intro, FORK_COPY.files, FORK_COPY.firstTurn, FORK_COPY.archive, FORK_COPY.archiveNote, "保留前 1 轮",
    FORK_COPY.excerptChip, "主目录", "新工作树"]) expect(texts).toContain(line);
  await app.press("id:fork-confirm");
  await app.waitFor("id:fork-error");
  const asked = JSON.parse(app.texts().find((text) => text.startsWith("{\"item\"")) ?? "{}");
  expect(asked).toMatchObject({ item: "msg-u2" });
  app.dispose();
});

test("iPhone: the message menu offers both actions on a first message", async () => {
  const app = await phone();
  await app.waitFor("id:msg-body:msg-u1");
  await app.longPress("id:msg-body:msg-u1");
  await app.waitFor("id:choice:fork");
  expect(app.shows("id:choice:restart")).toBe(true);
  await app.press("id:choice:fork");
  await app.waitFor("id:fork-confirm");
  app.dispose();
});

for (const [archive, expected] of [["pending", "true"], ["fail", FORK_COPY.archiveFailed]]) {
  test(`the fork opens with its prefilled draft while the source archive is ${archive}`, async () => {
    const app = await desktop({ archive });
    try {
      await app.waitFor("id:msg-restart:msg-u2");
      await app.press("id:msg-restart:msg-u2");
      await app.waitFor("id:fork-kept");
      await app.press("id:fork-archive");
      await app.press("id:fork-confirm");
      await app.waitFor("text:第二个问题");
      await app.waitFor(`text:${expected}`);
      expect(app.texts()).toContain("t-sync");
      await app.press("id:send-fork-draft");
      const sent = JSON.stringify({ thread: "t-sync", text: "第二个问题", attachments: [], refs: [] });
      await app.waitFor(`text:${sent}`);
    } finally {
      app.dispose();
    }
  });
}
