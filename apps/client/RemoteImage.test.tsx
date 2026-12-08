// Images in message Markdown (#578): honest chips, and a load only on a press. A chip is a button only for a host the app's
// capabilities let it reach (nsh.json `network.hosts`: exact hosts, no wildcards; the relay is listed, so it stands for "an allowed
// host" here); any other host gets a chip that is not pressable and says so. Hosts are shown as `URL` reads them (punycode), an
// address with a login or one that reads two ways is not loaded at all, http says 未加密. A press creates the image view of that chip
// only, never while the reply streams; a failure can be retried; what was loaded stays loaded across a remount.
// Headless: `nsh test RemoteImage.test.tsx`. Headless engines do not surface an image's request in `requests()`, so "nothing is
// requested" is asserted as "no image view exists": the image view is what makes the request, and it is only created by a press.
// NoRemoteFetch.test.tsx covers the real network and needs the macOS host.
import { expect, open, test } from "nsh/test";

const ALLOWED = "relay-staging-preview.6ah33l.apps.douni.one";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const start = () => open("./testing/RemoteImageApp.tsx", {
  platform: "macos", width: 800, height: 900, clock: {},
  network: { [`GET https://${ALLOWED}/a.png`]: { headers: { "content-type": "image/png" }, body: PNG } },
});
const A = `label:架构图，点击加载，将向 ${ALLOWED} 发起请求`;
const OFF = `label:离线图，点击加载，将向 ${ALLOWED} 发起请求`;
const PLAIN = `label:明文图，点击加载，将向 ${ALLOWED} 发起请求，未加密`;

test("each chip says what it will do: a button for a granted host, none for the rest, and why", async () => {
  const app = await start();
  await app.waitFor(A);
  expect(app.shows(OFF)).toBe(true);
  expect(app.shows(PLAIN)).toBe(true);
  const text = app.texts().join("\n");
  // A host the app may not reach: a chip that is not pressable (and http says 未加密 there too).
  expect(text).toContain("· 此主机未获准访问（other.example.org） · 未加密");
  expect(app.shows("label:图片未加载：监控截图，此主机未获准访问（other.example.org） · 未加密")).toBe(true);
  // A login in the address, a lookalike host (shown as punycode, and not granted), a data: URL, a relative path, another scheme.
  expect(text).toContain("· 含登录信息的地址不加载");
  expect(text).not.toContain("evil.example.net");
  expect(text).toContain("· 此主机未获准访问（xn--pple-43d.example.com）");
  expect(text).not.toContain("аpple");
  expect(text).toContain("· 内嵌数据 · 未加载");
  expect(text).toContain("· 相对路径 · 未加载");
  expect(text).toContain("· files.example.net · 未加载");
  // Nine chips, none loaded: no image view exists. Only the three granted ones (and the test's two switches) are buttons.
  expect(app.count("id:inert-image")).toBe(9);
  expect(app.count("role:button")).toBe(5);
  expect(app.count("id:remote-image")).toBe(0);
});

test("a chip of a host the app may not reach cannot be pressed", async () => {
  const app = await start();
  await app.waitFor(A);
  // Not a button: pressing where it is does nothing (no image view appears, the chip stays).
  await app.press("label:图片未加载：监控截图，此主机未获准访问（other.example.org） · 未加密").catch(() => {});
  await app.wait(200);
  expect(app.shows("label:图片未加载：监控截图，此主机未获准访问（other.example.org） · 未加密")).toBe(true);
  expect(app.count("id:remote-image")).toBe(0);
});

test("a press creates the image view of that chip only; the other chips stay chips", async () => {
  const app = await start();
  await app.waitFor(A);
  await app.press(A);
  await app.waitFor("id:remote-image");
  expect(app.count("id:remote-image")).toBe(1);
  expect(app.shows(OFF)).toBe(true);
  expect(app.shows(PLAIN)).toBe(true);
  expect(app.count("id:inert-image")).toBe(8);
  await app.wait(300);
  expect(app.count("id:remote-image")).toBe(1);
});

test("a failed load says so and can be retried", async () => {
  const app = await start();
  await app.waitFor(OFF);
  await app.failImages(`https://${ALLOWED}/off.png`);
  await app.press(OFF);
  await app.waitFor("id:remote-image-failed");
  expect(app.shows("label:离线图，加载失败，点击重试")).toBe(true);
  expect(app.count("id:remote-image")).toBe(0);
  // The retry makes the image view again and, the image still failing, ends in the same chip.
  await app.press("label:离线图，加载失败，点击重试");
  await app.waitFor("id:remote-image-failed");
  expect(app.shows("label:离线图，加载失败，点击重试")).toBe(true);
});

test("nothing loads while the reply is streaming, and what was loaded stays loaded when the row is made again", async () => {
  const app = await start();
  await app.waitFor(A);
  await app.press("id:stream");
  await expect(app.press(A)).rejects.toThrow();
  await app.wait(200);
  expect(app.count("id:remote-image")).toBe(0);
  await app.press("id:stream");
  await app.press(A);
  await app.waitFor("id:remote-image");
  await app.press("id:toggle");
  await app.waitFor("id:remote-image", { state: "gone" });
  await app.press("id:toggle");
  await app.waitFor("id:remote-image");
  expect(app.shows(A)).toBe(false);
});
