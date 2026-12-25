import { afterEach, expect, test } from "bun:test";
import { MemoryLocalStore } from "./index.ts";
import { browserDeviceProfile } from "./device-profile.ts";
import { closeSessions, createAccountHarness, settle, until } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

test("a browser is named after itself and its system", () => {
  const name = (ua: string, touch = 0) => Object.values(browserDeviceProfile(ua, touch)).join(" / ");
  const webkit = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
  expect(name(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit} Chrome/140.0.0.0 Safari/537.36`)).toBe("Chrome / macOS");
  expect(name(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit} Version/18.0 Safari/605.1.15`)).toBe("Safari / macOS");
  expect(name(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit} Version/18.0 Safari/605.1.15`, 5)).toBe("Safari / iPad");
  expect(name(`Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) ${webkit} Mobile/15E148`)).toBe("Bosun 应用 / iPhone");
  expect(name(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`)).toBe("Edge / Windows");
  expect(name("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox / Linux");
  expect(name(`Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) ${webkit} Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36`)).toBe("Bosun 应用 / Android");
  expect(name("")).toBe("浏览器 / 网页");
});

test("clients tell each other their names once, and never in the clear", async () => {
  const h = await createAccountHarness();
  h.header();
  const store = new MemoryLocalStore();
  const phone = await h.connect(h.phone, store);
  const laptop = await h.connect(h.laptop);
  const named = (session: typeof phone, id: string) => session.devices().find(d => d.device === id);
  await until(() => named(phone, h.laptop.device) !== undefined);
  expect(named(phone, h.laptop.device)).toMatchObject({ name: "未命名设备", platform: "客户端" });
  expect(h.settings.size).toBe(0);

  h.activateAccountKey();
  const own = browserDeviceProfile();
  await until(() => named(phone, h.laptop.device)?.name === own.name && named(laptop, h.phone.device)?.name === own.name);
  expect(named(phone, h.laptop.device)?.platform).toBe(own.platform);
  expect(JSON.stringify([...h.settings.values()])).not.toContain(own.name);

  h.drop();
  await until(() => phone.connection() === "connected" && laptop.connection() === "connected");
  await settle();
  expect(h.received.filter(({ msg }) => msg.t === "acct")).toHaveLength(2);
});
