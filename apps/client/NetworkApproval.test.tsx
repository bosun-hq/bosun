// Claude's network permission (`SandboxNetworkAccess`) on the real approval hosts, from the shape bosund records
// (testing/networkApprovals.ts): the desktop card, the rows that wait behind it, the decided receipt and the iPhone card.
// The card is titled 允许访问网络 and the host is its main line, in plain ASCII with no direction mark in it, and it is in
// what a screen reader reads. Headless: `nsh test NetworkApproval.test.tsx`. The notification text is in
// tests/client-approval/network-host.test.ts (it never names the host).
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { show } from "./testing/approvalQueue";
import { IDN_ASCII, KEYWORDS, PLAIN, SELECT } from "./testing/networkApprovals";

const NAMES = SELECT.slice("select:".length).split(",");

const SPOOF = "pay.example.testgpj.evil.test";
const HIDDEN = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

const desktop = async (): Promise<App> => {
  const app = await open("./testing/NetworkApprovalApp.tsx", { platform: "macos", width: 900, height: 2400, clock: {} });
  await app.waitFor("id:approval:itm_net_plain");
  await app.wait(2000);
  return app;
};

test("the card is titled 允许访问网络 with the host as its main line, and names it to a screen reader", async () => {
  const app = await desktop();
  const card = `role:group[需要你批准：允许访问网络 ${PLAIN}]`;
  expect(app.count(card)).toBe(1);
  expect(app.shows(`${card} >> text:/^允许访问网络 · /`)).toBe(true);
  expect(app.shows(`${card} >> text:${PLAIN}`)).toBe(true);
  expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
  expect(app.shows(`${card} >> role:button[拒绝]`)).toBe(true);
  // The English description the runtime sends is not a line of the card, and the tool name is not its title.
  expect(app.texts().join("\n")).not.toContain("Allow network connection");
  expect(app.shows(`${card} >> text:SandboxNetworkAccess`)).toBe(false);
  // The whole input is behind the raw parameters, one text an item.
  await app.press("id:raw:itm_net_plain");
  expect(app.count(`${card} >> role:group[原始参数] >> text:/./`)).toBe(3);
  expect(app.shows(`${card} >> role:group[原始参数] >> text:/"host": "api\\.example\\.test"/`)).toBe(true);
});

test("a host with a direction override is shown without it, and an internationalised one in ASCII, each with its note", async () => {
  const app = await desktop();
  await show(app, "itm_net_bidi");
  expect(app.count(`role:group[需要你批准：允许访问网络 ${SPOOF}]`)).toBe(1);
  expect(app.shows(`id:approval:itm_net_bidi >> text:${SPOOF}`)).toBe(true);
  expect(app.shows("id:approval:itm_net_bidi >> text:已移除不可见字符")).toBe(true);
  await show(app, "itm_net_idn");
  expect(app.count(`role:group[需要你批准：允许访问网络 ${IDN_ASCII}]`)).toBe(1);
  expect(app.shows(`id:approval:itm_net_idn >> text:${IDN_ASCII}`)).toBe(true);
  expect(app.shows("id:approval:itm_net_idn >> text:已转为 ASCII（punycode）形式")).toBe(true);
  for (const text of app.texts()) expect(HIDDEN.test(text)).toBe(false);
});

test("the waiting requests behind the open card are rows that name their host and decide nothing", async () => {
  const app = await desktop();
  expect(app.shows(`role:group[等你批准：允许访问网络 ${SPOOF}] >> role:button[显示]`)).toBe(true);
  expect(app.shows(`role:group[等你批准：允许访问网络 ${IDN_ASCII}] >> role:button[显示]`)).toBe(true);
  expect(app.shows(`id:approval-queued:itm_net_bidi >> text:允许访问网络 ${SPOOF}`)).toBe(true);
});

test("the decided receipts name the host, and read it whole", async () => {
  const app = await desktop();
  expect(app.shows("role:group[策略批准了 允许访问网络 api.example.test:8443]")).toBe(true);
  expect(app.shows("id:approval:itm_net_done >> text:允许访问网络 api.example.test:8443")).toBe(true);
  expect(app.shows(`role:group[策略拒绝了 允许访问网络 ${IDN_ASCII}]`)).toBe(true);
  await app.press("id:receipt-toggle:itm_net_done");
  expect(app.shows("id:receipt-details:itm_net_done")).toBe(true);
  expect(app.shows("id:receipt-details:itm_net_done >> text:/原因/")).toBe(false);
});

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const cards = async (): Promise<App> => {
  const app = await open("./testing/MobileCardsApp.tsx", { ...phone, host: { params: { network: "1", only: "itm_net_plain,itm_net_bidi,itm_net_idn,itm_net_done" } } });
  await app.waitFor("id:cards");
  await app.wait(2000);
  return app;
};

test("the iPhone card is titled 允许访问网络 with the host as its main line, in its label too", async () => {
  const app = await cards();
  const card = `role:group[需要你批准：允许访问网络 ${PLAIN}]`;
  expect(app.count(card)).toBe(1);
  expect(app.shows(`${card} >> text:/^允许访问网络 · /`)).toBe(true);
  expect(app.shows(`${card} >> text:${PLAIN}`)).toBe(true);
  expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
  expect(app.shows(`${card} >> role:button[拒绝]`)).toBe(true);
  expect(app.count(`role:group[需要你批准：允许访问网络 ${SPOOF}]`)).toBe(1);
  expect(app.shows(`id:approval:itm_net_bidi >> text:已移除不可见字符`)).toBe(true);
  expect(app.count(`role:group[需要你批准：允许访问网络 ${IDN_ASCII}]`)).toBe(1);
  expect(app.shows("id:approval:itm_net_idn >> text:已转为 ASCII（punycode）形式")).toBe(true);
  for (const text of app.texts()) expect(HIDDEN.test(text)).toBe(false);
  expect(app.texts().join("\n")).not.toContain("SandboxNetworkAccess");
});

test("the iPhone decided row names the host", async () => {
  const app = await cards();
  expect(app.shows("role:group[已批准 · 允许访问网络 api.example.test:8443]")).toBe(true);
});

test("a tool lookup is titled 查找可用工具 with every name whole, one a line, and says finding is not running", async () => {
  const app = await desktop();
  await show(app, "itm_ts_select");
  const card = `role:group[需要你批准：查找可用工具 ${NAMES.join("、")}]`;
  expect(app.count(card)).toBe(1);
  expect(app.shows(`${card} >> text:/^查找可用工具/`)).toBe(true);
  for (const name of NAMES) expect(app.shows(`${card} >> text:${name}`)).toBe(true);
  expect(app.shows(`${card} >> role:group[要加载的工具]`)).toBe(true);
  expect(app.shows(`${card} >> text:最多 5 个结果`)).toBe(true);
  expect(app.shows(`${card} >> text:只是查找工具，不会运行它们。`)).toBe(true);
  expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
  expect(app.shows(`${card} >> role:button[拒绝]`)).toBe(true);
  expect(app.texts().join("\n")).not.toContain("ToolSearch");
  await show(app, "itm_ts_words");
  const words = `role:group[需要你批准：查找可用工具 ${KEYWORDS}]`;
  expect(app.shows(`${words} >> role:group[查找的内容] >> text:${KEYWORDS}`)).toBe(true);
  expect(app.shows(`${words} >> text:/最多/`)).toBe(false);
});

test("the waiting lookups are rows that name their terms whole, and the receipt names the tool", async () => {
  const app = await desktop();
  expect(app.shows(`role:group[等你批准：查找可用工具 ${NAMES.join("、")}] >> role:button[显示]`)).toBe(true);
  expect(app.shows(`role:group[策略批准了 查找可用工具 ${KEYWORDS}]`)).toBe(true);
});

test("the iPhone lookup card says the same", async () => {
  const app = await open("./testing/MobileCardsApp.tsx", { ...phone, host: { params: { network: "1", only: "itm_ts_select,itm_ts_words,itm_ts_done" } } });
  await app.waitFor("id:cards");
  await app.wait(2000);
  const card = `role:group[需要你批准：查找可用工具 ${NAMES.join("、")}]`;
  expect(app.count(card)).toBe(1);
  expect(app.shows(`${card} >> text:/^查找可用工具/`)).toBe(true);
  for (const name of NAMES) expect(app.shows(`${card} >> text:${name}`)).toBe(true);
  expect(app.shows(`${card} >> text:只是查找工具，不会运行它们。`)).toBe(true);
  expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
  expect(app.shows(`${card} >> role:button[拒绝]`)).toBe(true);
  expect(app.shows(`role:group[需要你批准：查找可用工具 ${KEYWORDS}]`)).toBe(true);
  expect(app.shows(`role:group[已批准 · 查找可用工具 ${KEYWORDS}]`)).toBe(true);
});
