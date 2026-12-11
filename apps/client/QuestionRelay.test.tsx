// A relayed question card (protocol §10.5, Questions): 不回答 only where the record offers it, who asks and where an answer goes,
// an answer the writer refuses, and the declined and follow-up records. The signed command itself is
// tests/integration/client-commands.test.ts. Headless: `nsh test QuestionRelay.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const desktop = { platform: "macos", width: 1440, height: 900, clock: {} } as const;
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/QuestionRelayApp.tsx", { ...(params.phone ? phone : desktop), host: { params } });
  await app.waitFor("id:question:sign-q1");
  // The card settles before it decides anything.
  await app.wait(2000);
  return app;
};
const calls = (app: App) => app.texts().find(text => /^(answer|decline) /.test(text)) ?? "";
const disabled = { code: "ERR_NSH_TEST_DISABLED" };

const answerBoth = async (app: App) => {
  await app.press("id:option:sign-q1:1");
  await app.wait(2000);
  await app.press("id:submit:sign-q1");
  await app.press("id:option:sign-q1:2");
  await app.wait(2000);
  await app.press("id:submit:sign-q1");
};

test("the card says who asks and where an answer goes, and numbers questions that have no header", async () => {
  const app = await start();
  expect(app.shows("id:question:sign-q1 >> text:/在本轮提问$/")).toBe(true);
  expect(app.shows("id:question:sign-q1 >> text:/请不要在这里输入密码或密钥。$/")).toBe(true);
  expect(app.shows("id:qtab:sign-q1:1 >> text:问题 1")).toBe(true);
  expect(app.shows("id:decline:sign-q1 >> text:不回答")).toBe(true);
  expect(app.shows("id:skip:sign-q1")).toBe(false);
});

test("an answer is signed once for the whole card", async () => {
  const app = await start();
  await answerBoth(app);
  await app.waitFor("text:/^answer /");
  expect(calls(app)).toBe("answer t-sign sign-q1 q1=staging q2=类型检查");
});

test("不回答 signs one decline, with no picks", async () => {
  const app = await start();
  await app.press("id:decline:sign-q1");
  await app.waitFor("text:/^decline /");
  await expect(app.press("id:decline:sign-q1")).rejects.toMatchObject(disabled);
  expect(calls(app)).toBe("decline t-sign sign-q1");
});

test("an answer the writer refuses is said on the card, which keeps the picks", async () => {
  const app = await start({ refuse: "1" });
  await answerBoth(app);
  await app.waitFor("id:qrefused:sign-q1");
  expect(app.shows("id:submit:sign-q1 >> text:确定（1 项）")).toBe(true);
});

test("a declined card says so, and a follow-up says that typing sends a new message", async () => {
  const declined = await start({ state: "declined" });
  expect(declined.shows("id:question:sign-q1 >> text:你选择了不回答")).toBe(true);
  expect(declined.shows("id:decline:sign-q1")).toBe(false);
  const followUp = await start({ state: "follow_up" });
  expect(followUp.shows("id:question:sign-q1 >> text:这不是答题卡：在输入框发送的内容会作为一条新消息发给智能体。")).toBe(true);
  expect(followUp.shows("id:decline:sign-q1")).toBe(false);
});

test("the iPhone card has the same lines and signs the same decline", async () => {
  const app = await start({ phone: "1" });
  expect(app.shows("id:question:sign-q1 >> text:/在本轮提问$/")).toBe(true);
  expect(app.shows("id:question:sign-q1 >> text:/请不要在这里输入密码或密钥。$/")).toBe(true);
  await app.press("id:decline:sign-q1");
  await app.waitFor("text:/^decline /");
  expect(calls(app)).toBe("decline t-sign sign-q1");
});
