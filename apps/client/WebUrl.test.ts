// Web addresses in messages (#578): the host that is shown is the host the platform asks (`URL`, punycode included), an address that
// carries a login or reads two ways is refused, and the app's network grant is known statically. `nsh test WebUrl.test.ts`
import { expect, test } from "nsh/test";
import { host as secretHost } from "./src/ui/cards/SecretCard";
import { imageHost } from "./src/ui/RemoteImage";
import { pathInProject } from "./src/ui/links";
import { externalLinkUrl, networkGranted, parseWebUrl } from "./src/ui/web-url";

const RELAY = "relay-staging-preview.6ah33l.apps.douni.one";

test("the shown host is the asked host, lowercase, punycode, with a non-default port", () => {
  expect(parseWebUrl("https://EXAMPLE.com:8443/a?b=1")).toMatchObject({ ok: true, host: "example.com:8443", secure: true, granted: false });
  expect(parseWebUrl("https://аpple.com/x")).toMatchObject({ ok: true, host: "xn--pple-43d.com" });
  expect(parseWebUrl("https://münchen.de/")).toMatchObject({ ok: true, host: "xn--mnchen-3ya.de" });
  expect(parseWebUrl("http://x.com:80/")).toMatchObject({ ok: true, host: "x.com", secure: false });
  expect(parseWebUrl(`https://${RELAY}/a.png`)).toMatchObject({ ok: true, host: RELAY, granted: true });
  expect(parseWebUrl(`http://${RELAY}/a.png`)).toMatchObject({ ok: true, granted: true, secure: false });
});

test("a login, a backslash, a tab, a space or a missing host is refused, not shown with a host that may be wrong", () => {
  // `good.com` is the login, the host asked is `evil.com`: a shown "good.com" would lie.
  expect(parseWebUrl("https://good.com@evil.com/x")).toEqual({ ok: false, reason: "login" });
  expect(parseWebUrl("https://user:pw@h.com/")).toEqual({ ok: false, reason: "login" });
  // `\` ends the host in WHATWG (the host is evil.com) but reads as a path to a person: refused.
  expect(parseWebUrl("https://evil.com\\@good.com/x.png")).toEqual({ ok: false, reason: "invalid" });
  expect(parseWebUrl("https://exa\tmple.com/x")).toEqual({ ok: false, reason: "invalid" });
  expect(parseWebUrl("https://a b.com")).toEqual({ ok: false, reason: "invalid" });
  expect(parseWebUrl("https://a.com/\nx")).toEqual({ ok: false, reason: "invalid" });
  expect(parseWebUrl("https://")).toEqual({ ok: false, reason: "invalid" });
  expect(parseWebUrl("https:///x")).toEqual({ ok: false, reason: "invalid" });
  for (const url of ["ftp://x/y", "//x.com/y", "./a.png", "data:image/png;base64,AA", "javascript:alert(1)", "mailto:a@b.co"]) {
    expect(parseWebUrl(url)).toEqual({ ok: false, reason: "scheme" });
  }
});

test("the network grant is read from nsh.json: exact hosts only", () => {
  expect(networkGranted(RELAY)).toBe(true);
  expect(networkGranted(RELAY.toUpperCase())).toBe(true);
  expect(networkGranted(`sub.${RELAY}`)).toBe(false);
  expect(networkGranted("example.com")).toBe(false);
  expect(networkGranted("")).toBe(false);
});

test("the chip names the host as URL reads it, or why there is none", () => {
  expect(imageHost("https://user:pw@CDN.Example.com:8443/a.png?x=1")).toBe("cdn.example.com:8443");
  expect(imageHost("https://аpple.com/x")).toBe("xn--pple-43d.com");
  expect(imageHost("https://evil.com\\@good.com/x")).toBe("无法确认的地址");
  expect(imageHost("https://exa\tmple.com/x")).toBe("无法确认的地址");
  expect(imageHost("data:image/png;base64,AAAA")).toBe("内嵌数据");
  expect(imageHost("./a.png")).toBe("相对路径");
  expect(imageHost("ftp://files.example.net/f")).toBe("files.example.net");
});

test("what is handed to the system is the address that was shown", () => {
  expect(externalLinkUrl("HTTPS://Example.com/Up")).toBe("https://example.com/Up");
  expect(externalLinkUrl("https://аpple.com/x")).toBe("https://xn--pple-43d.com/x");
  expect(externalLinkUrl("https://good.com@evil.com/x")).toBeUndefined();
  expect(externalLinkUrl("mailto:team@example.com")).toBe("mailto:team@example.com");
  expect(externalLinkUrl("mailto:a@b.co\nx")).toBeUndefined();
});

test("a path that leaves the project is refused before anything reads a file", () => {
  expect(pathInProject("src/a.ts", "/work/app")).toBe("src/a.ts");
  expect(pathInProject("./src/a.ts", "/work/app")).toBe("src/a.ts");
  expect(pathInProject("/work/app/src/a.ts", "/work/app")).toBe("src/a.ts");
  for (const path of ["/etc/passwd", "../../etc/passwd", "src/../../x", "..\\x", "/work/application/x"]) expect(pathInProject(path, "/work/app")).toBeUndefined();
});

test("the address of a secret request is shown by its real host, and one that cannot be trusted gets no button", () => {
  expect(secretHost("https://platform.deepseek.com/api_keys")).toBe("platform.deepseek.com");
  expect(secretHost("https://аpple.com/keys")).toBe("xn--pple-43d.com");
  // `good.com` here is the login: the old label would have said "good.com" for a page on evil.com.
  for (const url of ["https://good.com@evil.com/x", "https://evil.com\\@good.com/", "javascript:alert(1)", "file:///etc/passwd", "ftp://x/y", "https://", ""]) expect(secretHost(url)).toBe("");
});
