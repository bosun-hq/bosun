import { expect, open, test } from "nsh/test";

const host = globalThis as typeof globalThis & {
  process?: { env?: { BOSUN_LOCAL_STORE_TEST_URL?: string } };
};
const testWithBroker = host.process?.env?.BOSUN_LOCAL_STORE_TEST_URL ? test : test.skip;

testWithBroker("the native live-store fixture serves real localStore calls", async () => {
  const app = await open("./NativeLiveStore.tsx", { network: "live" });
  await app.waitFor("id:finished", { timeout: 30_000 });
  expect(app.texts()).toContain("closed");
}, 45_000);
