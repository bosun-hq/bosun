// One handler for every link in message Markdown (#578). Handed to the system: http(s) addresses that `URL` reads with a host, no
// login and no ambiguity (as the normalised address that was shown), and mailto:; never file:, javascript:, data:, custom schemes,
// protocol-relative, tel, ftp. In the app (on a real store over the fake source): a subtask reference, a known pull request, a path
// inside the project; a path that leaves it is refused. Headless: `nsh test Links.test.tsx` (testing/LinksApp.tsx records what the
// handler passes to `openUrl`).
import { expect, open, test } from "nsh/test";
import manifest from "./nsh.json";
import { createStore } from "./src/store";
import { linkContextMenuItems, tableCellContextMenuItems } from "./src/ui/context-menus";
import { canOpenMessageLink, externalLinkUrl, openMessageLink } from "./src/ui/links";
import { FakeDataSource } from "./testing/fixtures/fake";
import { LINKS } from "./testing/LinksApp";

test("the manifest grants the schemes used by message links and remote editor launchers", () => {
  expect(manifest.capabilities.openUrl).toEqual({ schemes: ["http", "https", "mailto", "vscode", "cursor", "zed", "jetbrains-gateway"] });
});

// label -> what the system gets (undefined: nothing).
const OPENED: Record<string, string | undefined> = {
  "https站": "https://example.com/a?b=1#c",
  "http站": "http://example.org/x",
  "大写HTTPS": "https://example.com/Up",
  "邮件": "mailto:team@example.com",
};

test("what may be handed to the system: http(s) with a host and no login, mailto: with an address, nothing else", () => {
  for (const [url, handed] of [["https://example.com", "https://example.com/"], ["http://a.b/c?d#e", "http://a.b/c?d#e"], ["HTTPS://X.com", "https://x.com/"],
    ["mailto:a@b.co", "mailto:a@b.co"]] as const) expect(externalLinkUrl(url)).toBe(handed);
  for (const url of ["", " ", "https://", "https:///x", "http:", "mailto:", "file:///etc/passwd", "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x",
    "vscode://file/x", "//evil.example/x", "ftp://x/y", "tel:1", "bosun://thread/a/ref/b", "https://a b.com", "https://a.com/\nx", "java\tscript:alert(1)", "/relative/path", "x.ts:12",
    "https://good.com@evil.com/x", "https://evil.com\\@good.com/x"]) {
    expect(externalLinkUrl(url)).toBeUndefined();
  }
});

for (const platform of ["macos", "ios"] as const) {
  test(`pressing each kind of link (${platform}) hands over only the allowed ones, as the address that was shown`, async () => {
    const app = await open("./testing/LinksApp.tsx", { platform, width: platform === "ios" ? 390 : 700, height: platform === "ios" ? 844 : 700, clock: {} });
    await app.waitFor("text:https站");
    for (const [label] of LINKS) await app.press(`text:${label}`);
    expect(app.openedUrls()).toEqual(Object.values(OPENED));
  });
}

const link = async (url: string) => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");
  openMessageLink(store, url);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return store;
};

test("in the app: a subtask reference, a known pull request and a path in the project open their own place", async () => {
  expect((await link("bosun://thread/berth-st1/ref/ref-token_123")).split.activeThread()).toBe("berth-st1");
  const pr = (await link("https://github.com/example/pay-gateway/pull/88")).split.active();
  expect(pr).toMatchObject({ kind: "pr", repo: "example/pay-gateway", number: 88 });
  expect((await link("src/pay_core/sign.py:88")).split.active()).toMatchObject({ kind: "files", path: "src/pay_core/sign.py", line: 88 });
});

test("in the app: a path that leaves the project, a file: URL out of it and a subtask reference to nowhere open nothing", async () => {
  for (const url of ["/etc/passwd", "../../etc/passwd", "src/../../x.ts", "file:///etc/passwd", "bosun://thread/not-a-thread/ref/1", "javascript:alert(1)", "vscode://file/x"]) {
    const store = await link(url);
    expect(store.split.active() ?? null).toBeNull();
  }
});

test("desktop link and table cell context menus include open/copy actions only for allowed links", async () => {
  const store = createStore(new FakeDataSource());
  await store.load();
  await store.select("t-pay");

  expect(canOpenMessageLink(store, "https://linear.app/team/issue/FA-1030")).toBe(true);
  expect(canOpenMessageLink(store, "src/pay_core/sign.py:88")).toBe(true);
  expect(canOpenMessageLink(store, "javascript:alert(1)")).toBe(false);
  expect(canOpenMessageLink(store, "/etc/passwd")).toBe(false);

  const webLabels = linkContextMenuItems({
    store,
    url: "https://linear.app/team/issue/FA-1030",
    label: "FA-1030",
    extra: [{ label: "复制整条消息", onSelect: () => {} }],
  }).map((item) => ("type" in item ? "---" : item.label));
  expect(webLabels).toEqual(["打开链接", "复制链接", "复制文本", "---", "复制整条消息"]);

  const bareLabels = linkContextMenuItems({
    store,
    url: "https://linear.app/team/issue/FA-1030",
    label: "https://linear.app/team/issue/FA-1030",
  }).map((item) => ("type" in item ? "---" : item.label));
  expect(bareLabels).toEqual(["打开链接", "复制链接"]);

  const unsafeLabels = linkContextMenuItems({
    store,
    url: "javascript:alert(1)",
    label: "脚本",
  }).map((item) => ("type" in item ? "---" : item.label));
  expect(unsafeLabels).toEqual(["复制链接", "复制文本"]);

  const cellLabels = tableCellContextMenuItems({ text: "FA-1030", csv: () => "a,b\n1,2" }).map((item) => ("type" in item ? "---" : item.label));
  expect(cellLabels).toEqual(["复制单元格", "复制表格（CSV）"]);
});

test("desktop right-click on an inline Markdown link shows open/copy actions and copies the URL", async () => {
  const app = await open("./testing/LinksApp.tsx", { platform: "macos", width: 700, height: 700, clock: {} });
  await app.waitFor("text:https站");
  await app.rightClick("text:https站");
  expect(app.menu()?.map((item) => item.label)).toEqual(["打开链接", "复制链接", "复制文本"]);
  await app.chooseMenuItem("复制链接");
  expect(app.clipboard()).toBe("https://example.com/a?b=1#c");
});
