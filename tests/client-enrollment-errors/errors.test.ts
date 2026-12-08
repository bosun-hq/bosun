// What the sign-in, recovery, join and relay-change dialogs tell the person when a step fails (#648): one
// classifier, one table. apps/client is ignored by `bun test` (bunfig.toml), so the pure decisions are
// covered here, where CI collects them.
import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { EnrollmentFailure, enrollmentError, enrollmentMessage, enrollmentProblem } from "../../apps/client/src/enrollment/adapter";
import { describeError, logEnrollmentError } from "../../apps/client/src/enrollment/diagnostics";
import {
  classifyEnrollmentError, closeKind, HttpFailure, isNetworkDenial, problemMessage, redactForLog, retryAfterMs, unknownMessage, waitText,
  type ProblemKind,
} from "../../apps/client/src/enrollment/errors";
import { changeRelay, relayChangeFailureText, RelayChangeFailure } from "../../apps/client/src/enrollment/relay-choice";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";

const code = (name: string, message = "", extra: object = {}) => Object.assign(new Error(message), { code: name, ...extra });
const named = (name: string, message = "") => Object.assign(new Error(message), { name });
const signal = () => AbortSignal.timeout(5_000);

const copy = {
  network: "无法连接账号服务。请检查网络后重试。",
  server: "账号服务暂时出了问题。请稍后再试。",
  rateLimited: "尝试次数过多。请稍后再试。",
  blocked: "当前版本无法连接账号服务。请更新 Bosun 后重试。",
  invalidCode: "验证码不正确或已过期。请检查后重试，或重新获取。",
};

describe("the copy", () => {
  test("is short, fixed wording per cause", () => {
    expect(problemMessage("network")).toBe(copy.network);
    expect(problemMessage("server")).toBe(copy.server);
    expect(problemMessage("rate_limited")).toBe(copy.rateLimited);
    expect(problemMessage("blocked")).toBe(copy.blocked);
    expect(problemMessage("invalid_code")).toBe(copy.invalidCode);
    expect(problemMessage("code_attempts")).toBe("验证码尝试次数过多。请重新获取验证码。");
    expect(problemMessage("invalid_email")).toBe("邮箱地址无法使用。请检查后重试。");
    expect(problemMessage("registration_closed")).toBe("这个服务器暂不开放新账号注册。");
    expect(problemMessage("account_disabled")).toBe("这个账号已被停用。");
    expect(problemMessage("fixture_only")).toBe("这个环境只允许测试邮箱登录。");
    expect(unknownMessage).toBe("操作未完成，请重试。");
  });

  test("a wait is rounded up and only shown when it is real", () => {
    expect(problemMessage("rate_limited", 30_000)).toBe("尝试次数过多。请 30 秒后再试。");
    expect(problemMessage("rate_limited", 1)).toBe("尝试次数过多。请 1 秒后再试。");
    expect(problemMessage("rate_limited", 61_000)).toBe("尝试次数过多。请 2 分钟后再试。");
    expect(problemMessage("rate_limited", 5_400_000)).toBe("尝试次数过多。请 2 小时后再试。");
    for (const bad of [undefined, 0, -5, Number.NaN, 90 * 24 * 3_600_000]) expect(problemMessage("rate_limited", bad)).toBe(copy.rateLimited);
    expect(waitText(59_001)).toBe("1 分钟");
  });

  test("a wait goes only into the rate-limit message", () => {
    expect(enrollmentMessage("network", 30_000)).toBe(copy.network);
    expect(enrollmentMessage("rate_limited", 30_000)).toBe("尝试次数过多。请 30 秒后再试。");
    expect(enrollmentMessage("failed")).toBe(unknownMessage);
  });
});

describe("retry-after", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  test("whole seconds or an HTTP date, nothing invented", () => {
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs(" 5 ")).toBe(5_000);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60_000);
    for (const bad of [null, undefined, "", "soon", "0", "-4", "1.5", "Wed, 31 Dec 2025 00:00:00 GMT", "99999999"]) expect(retryAfterMs(bad, now)).toBeUndefined();
  });
});

type Row = [label: string, error: unknown, kind: ProblemKind, afterMs?: number];
const table: Row[] = [
  // The native app denied the configured host (capability network.hosts missing in the build).
  ["NSH ERR_ACCESS_DENIED code", code("ERR_ACCESS_DENIED", "network request to `https://account.example.test` is not granted"), "blocked"],
  ["NSH ERR_ACCESS_DENIED with the network permission", code("ERR_ACCESS_DENIED", "denied", { permission: "network" }), "blocked"],
  ["NSH ERR_ACCESS_DENIED naming a host", code("ERR_ACCESS_DENIED", "request to host account.example.test denied"), "blocked"],
  ["denial behind fetch failed", new TypeError("fetch failed", { cause: code("ERR_ACCESS_DENIED", "network request is not granted") }), "blocked"],
  ["denial two levels down", new Error("x", { cause: new TypeError("fetch failed", { cause: { code: "ERR_ACCESS_DENIED", message: "http request denied" } }) }), "blocked"],
  ["ECONNREFUSED behind fetch failed", new TypeError("fetch failed", { cause: code("ECONNREFUSED") }), "network"],
  // The same code for other capabilities is not a network problem.
  ["files denied", code("ERR_ACCESS_DENIED", "file access is not granted", { permission: "files" }), "unknown"],
  ["picker denied", code("ERR_ACCESS_DENIED", "the picker is not granted"), "unknown"],
  ["share denied", code("ERR_ACCESS_DENIED", "sharing denied", { permission: "share" }), "unknown"],
  ["notification denied", code("ERR_ACCESS_DENIED", "notifications are not granted"), "unknown"],
  // Local store and keychain failures say "timed out" too.
  ["keychain timed out", new Error("keychain operation timed out"), "unknown"],
  ["store timed out", new Error("STORE_OPENING timed out"), "unknown"],
  ["credential store offline", new Error("credential store is offline"), "unknown"],
  ["a bare 'dns' or 'offline' in a local message", new Error("machine offline, dns name of the device"), "unknown"],
  ["NSH grant hint without a code", new Error("`https://x.test` is not granted; add its host to capabilities.network.hosts or a GET rule in capabilities.network.http"), "blocked"],
  ["denial behind a wrapper", new Error("sign-in failed", { cause: code("ERR_ACCESS_DENIED", "network request denied") }), "blocked"],
  ["bare denial behind fetch failed (no message of its own)", new TypeError("fetch failed", { cause: { code: "ERR_ACCESS_DENIED" } }), "blocked"],
  ["a failure of this client's own", new EnrollmentFailure("blocked"), "blocked"],
  // Unreachable, offline, DNS, TLS, timeout.
  ["fetch failed", new TypeError("fetch failed"), "network"],
  ["Failed to fetch", new TypeError("Failed to fetch"), "network"],
  ["Load failed", new TypeError("Load failed"), "network"],
  ["connection refused", code("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1"), "network"],
  ["connection reset", code("ECONNRESET"), "network"],
  ["DNS", code("ENOTFOUND", "getaddrinfo ENOTFOUND account.example.test"), "network"],
  ["offline", code("ERR_INTERNET_DISCONNECTED"), "network"],
  ["TLS certificate", code("CERT_HAS_EXPIRED", "certificate has expired"), "network"],
  ["TLS text", new Error("TLS handshake failed"), "network"],
  ["timeout signal", named("TimeoutError", "The operation timed out"), "network"],
  ["timed out text", new Error("request timed out"), "network"],
  ["socket lost", new EnrollmentFailure("network"), "network"],
  ["pairing socket closed", new ProtocolError("pair_closed", "relay connection closed during pairing"), "network"],
  ["wrapped transport error", new Error("x", { cause: new TypeError("fetch failed") }), "network"],
  // 5xx and unexpected responses.
  ["HTTP 500", new HttpFailure(500), "server"],
  ["HTTP 502", new HttpFailure(502, "bad_gateway"), "server"],
  ["HTTP 503", new HttpFailure(503), "server"],
  ["HTTP 404 on the sign-in route", new HttpFailure(404), "server"],
  ["relay busy", new ProtocolError("busy", "relay is busy"), "server"],
  ["unexpected response", new EnrollmentFailure("server"), "server"],
  // Rate limits.
  ["HTTP 429 without a wait", new HttpFailure(429), "rate_limited"],
  ["HTTP 429 with a wait", new HttpFailure(429, undefined, 30_000), "rate_limited", 30_000],
  ["rate_limit code from the account service", new HttpFailure(400, "rate_limit"), "rate_limited"],
  ["relay shedding load: 503 rate_limited and Retry-After", new HttpFailure(503, "rate_limited", 5_000), "rate_limited", 5_000],
  ["too many attempts at the code: waiting does not help", new HttpFailure(403, "TOO_MANY_ATTEMPTS"), "code_attempts"],
  ["socket rate_limit (pair.ts spelling)", new ProtocolError("rate_limit", "relay rejected pairing operation (rate_limit)"), "rate_limited"],
  ["socket close 1013", new EnrollmentFailure("rate_limited"), "rate_limited"],
  ["invalid email", new HttpFailure(400, "INVALID_EMAIL"), "invalid_email"],
  ["registration closed (relay code)", new HttpFailure(403, "registration_unavailable"), "registration_closed"],
  ["account disabled (relay code)", new HttpFailure(403, "disabled"), "account_disabled"],
  ["fixture email required", new HttpFailure(403, "fixture_email_required"), "fixture_only"],
  ["rate_limited from the socket", new ProtocolError("rate_limited", "Relay rejected enrollment operation"), "rate_limited"],
  ["a rate limit with a wait from this client", new EnrollmentFailure("rate_limited", { afterMs: 12_000 }), "rate_limited", 12_000],
  // A wrong or expired code.
  ["INVALID_OTP", new HttpFailure(400, "INVALID_OTP"), "invalid_code"],
  ["OTP_EXPIRED", new HttpFailure(400, "OTP_EXPIRED"), "invalid_code"],
  // Last resort.
  ["an unknown 4xx", new HttpFailure(418), "unknown"],
  ["a plain error", new Error("something odd"), "unknown"],
  ["a cancel", named("AbortError", "The operation was aborted"), "unknown"],
  ["a protocol error this client cannot place", new ProtocolError("invalid", "Pairing relay requires TLS"), "unknown"],
  ["a failure of this client's own, generic", new EnrollmentFailure("failed"), "unknown"],
  ["its own specific failure is not a network one", new EnrollmentFailure("machine_offline"), "unknown"],
  ["a thrown string", "boom", "unknown"],
  ["undefined", undefined, "unknown"],
];

describe("classifyEnrollmentError", () => {
  for (const [label, error, kind, afterMs] of table) {
    test(label, () => {
      const problem = classifyEnrollmentError(error);
      expect(problem.kind).toBe(kind);
      expect(problem.retryable).toBe(true);
      expect(problem.afterMs).toBe(afterMs);
      expect(problem.userMessage).toBe(kind === "unknown" ? unknownMessage : problemMessage(kind, afterMs));
    });
  }

  test("a message never carries what the error carried", () => {
    const secret = new Error("https://account.example.test/x?token=abc123 for person@example.test code 123456 ERR_ACCESS_DENIED");
    const text = classifyEnrollmentError(secret).userMessage;
    for (const leaked of ["https", "example", "abc123", "person", "123456", "ERR_"]) expect(text).not.toContain(leaked);
  });
});

describe("enrollmentError and enrollmentProblem", () => {
  test("a specific code of this client wins, then the store problems, then the classifier", () => {
    expect(enrollmentError(new EnrollmentFailure("expired"))).toBe("expired");
    expect(enrollmentError(new Error("STORE_CREDENTIAL_LOCKED"))).toBe("store_locked");
    const unconfigured = enrollmentError(new Error("IOS_KEYCHAIN_UNCONFIGURED"));
    expect(unconfigured).toBe("store_unconfigured");
    expect(enrollmentMessage(unconfigured)).toContain("未配置系统钥匙串访问权限");
    expect(enrollmentError(new Error("LINUX_CREDENTIAL_LOCKED"))).toBe("linux_store_locked");
    expect(enrollmentError(new TypeError("fetch failed"))).toBe("network");
    expect(enrollmentError(new HttpFailure(500))).toBe("server");
    expect(enrollmentError(new Error("odd"))).toBe("failed");
  });

  test("the wait travels with the code", () => {
    expect(enrollmentProblem(new EnrollmentFailure("rate_limited", { afterMs: 20_000 }))).toEqual({ code: "rate_limited", afterMs: 20_000 });
    expect(enrollmentProblem(new HttpFailure(429))).toEqual({ code: "rate_limited" });
  });

  test("the same condition gives the same reason on every attempt", () => {
    const denied = () => code("ERR_ACCESS_DENIED", "network request is not granted");
    for (let attempt = 0; attempt < 3; attempt++) expect(enrollmentProblem(denied())).toEqual({ code: "blocked" });
  });
});

describe("the account service as the sign-in sees it", () => {
  const ok = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init });
  const relay = (respond: (url: string) => Response | Promise<Response>) =>
    provisioningRelay("wss://account.example.test/ws", async (url) => respond(url));
  const outcome = (run: () => Promise<unknown>) => run().then(() => null, (error: unknown) => enrollmentProblem(error));

  test("a host the build's manifest does not name says which host, on every attempt, and no URL", async () => {
    let calls = 0;
    const denied = relay(() => { calls++; throw code("ERR_ACCESS_DENIED", "network request to `https://account.example.test` is not granted"); });
    const expected = { code: "host_not_granted", host: "account.example.test" };
    for (let attempt = 0; attempt < 3; attempt++) expect(await outcome(() => denied.sendCode("person@example.test", signal()))).toEqual(expected);
    expect(calls).toBe(3);
    expect(await outcome(() => denied.signIn("person@example.test", "123456", signal()))).toEqual(expected);
    const message = enrollmentMessage("host_not_granted", undefined, "account.example.test");
    expect(message).toBe("此版本的网络权限不包含 account.example.test，无法连接账号服务。");
    expect(message).not.toContain("更新");
    expect(message).not.toMatch(/[a-z]+:\/\//);
    // A port-qualified development endpoint is named with its port.
    const local = provisioningRelay("ws://127.0.0.9:8787/ws", async () => { throw code("ERR_ACCESS_DENIED"); });
    expect(await outcome(() => local.sendCode("a@b.test", signal()))).toEqual({ code: "host_not_granted", host: "127.0.0.9:8787" });
  });

  test("a denial for a host the build does name is still the version wording", async () => {
    // The default staging relay and loopback are in the development manifest (nsh.json `capabilities.network.hosts`).
    for (const endpoint of ["wss://relay-staging-preview.6ah33l.apps.douni.one/ws", "ws://127.0.0.1:8787/ws", "ws://localhost:9/ws"]) {
      const denied = provisioningRelay(endpoint, async () => { throw code("ERR_ACCESS_DENIED", "not granted"); });
      expect(await outcome(() => denied.sendCode("a@b.test", signal()))).toEqual({ code: "blocked" });
    }
    expect(enrollmentMessage("blocked")).toBe(copy.blocked);
    // Without a host, the ungranted wording stays accurate and names none.
    expect(enrollmentMessage("host_not_granted")).toBe("此版本的网络权限不包含所配置的账号服务地址，无法连接。");
    expect(enrollmentMessage("host_not_granted", undefined, "evil host/with spaces")).toBe("此版本的网络权限不包含所配置的账号服务地址，无法连接。");
    // Callers asking only "may this build reach it" still see a denial.
    expect(classifyEnrollmentError(new EnrollmentFailure("host_not_granted", { host: "x.test" })).kind).toBe("blocked");
  });

  test("a network failure and a timeout are 'cannot reach'", async () => {
    expect(await outcome(() => relay(() => { throw new TypeError("fetch failed"); }).sendCode("a@b.test", signal()))).toEqual({ code: "network" });
    expect(await outcome(() => relay(() => { throw named("TimeoutError"); }).sendCode("a@b.test", signal()))).toEqual({ code: "network" });
  });

  test("a cancelled request stays a cancel", async () => {
    const failure = await relay(() => { throw named("AbortError"); }).sendCode("a@b.test", signal()).then(() => null, (error: unknown) => error);
    expect((failure as Error).name).toBe("AbortError");
  });

  test("a redirect the client refuses to follow is an unexpected response", async () => {
    expect(await outcome(() => relay(() => { throw new TypeError("the response was a redirect and redirect is \"error\""); }).sendCode("a@b.test", signal())))
      .toEqual({ code: "server" });
  });

  test("429 uses the server's wait only when it gives one", async () => {
    const waiting = relay(() => new Response("{}", { status: 429, headers: { "X-Retry-After": "42" } }));
    expect(await outcome(() => waiting.sendCode("a@b.test", signal()))).toEqual({ code: "rate_limited", afterMs: 42_000 });
    const standard = relay(() => new Response("{}", { status: 429, headers: { "Retry-After": "7" } }));
    expect(await outcome(() => standard.sendCode("a@b.test", signal()))).toEqual({ code: "rate_limited", afterMs: 7_000 });
    const silent = relay(() => new Response("{}", { status: 429 }));
    expect(await outcome(() => silent.sendCode("a@b.test", signal()))).toEqual({ code: "rate_limited" });
    const garbage = relay(() => new Response("{}", { status: 429, headers: { "Retry-After": "tomorrow" } }));
    expect(await outcome(() => garbage.sendCode("a@b.test", signal()))).toEqual({ code: "rate_limited" });
  });

  test("the relay's own load shedding (503, rate_limited, Retry-After) is a rate limit, other 5xx are server problems", async () => {
    const shedding = relay(() => new Response(JSON.stringify({ v: 0, t: "error", code: "rate_limited" }), { status: 503, headers: { "Retry-After": "5" } }));
    expect(await outcome(() => shedding.sendCode("a@b.test", signal()))).toEqual({ code: "rate_limited", afterMs: 5_000 });
    for (const status of [500, 502, 503, 504]) {
      expect(await outcome(() => relay(() => new Response("oops", { status })).sendCode("a@b.test", signal()))).toEqual({ code: "server" });
    }
  });

  test("a wrong or expired code is named, a lockout is a rate limit, an unknown 4xx stays generic", async () => {
    const answer = (status: number, body: unknown) => relay(() => new Response(JSON.stringify(body), { status }));
    expect(await outcome(() => answer(400, { code: "INVALID_OTP", message: "Invalid OTP" }).signIn("a@b.test", "000000", signal()))).toEqual({ code: "invalid_code" });
    expect(await outcome(() => answer(400, { code: "OTP_EXPIRED" }).signIn("a@b.test", "000000", signal()))).toEqual({ code: "invalid_code" });
    expect(await outcome(() => answer(403, { code: "TOO_MANY_ATTEMPTS" }).signIn("a@b.test", "000000", signal()))).toEqual({ code: "code_attempts" });
    expect(await outcome(() => answer(400, { code: "INVALID_EMAIL", message: "Invalid email" }).sendCode("a", signal()))).toEqual({ code: "invalid_email" });
    expect(await outcome(() => answer(401, { code: "SOMETHING_ELSE" }).signIn("a@b.test", "000000", signal()))).toEqual({ code: "failed" });
  });

  test("the account service's own refusals are named, by code or by its exact message, never by arbitrary text", async () => {
    const answer = (body: unknown) => relay(() => new Response(JSON.stringify(body), { status: 403 }));
    expect(await outcome(() => answer({ error: "registration_unavailable" }).signIn("a@b.test", "1", signal()))).toEqual({ code: "registration_closed" });
    expect(await outcome(() => answer({ error: "disabled" }).signIn("a@b.test", "1", signal()))).toEqual({ code: "account_disabled" });
    expect(await outcome(() => answer({ message: "Registration unavailable" }).signIn("a@b.test", "1", signal()))).toEqual({ code: "registration_closed" });
    expect(await outcome(() => answer({ message: "Account disabled" }).signIn("a@b.test", "1", signal()))).toEqual({ code: "account_disabled" });
    expect(await outcome(() => answer({ message: "Fixture email required" }).sendCode("a@b.test", signal()))).toEqual({ code: "fixture_only" });
    expect(await outcome(() => answer({ message: "Please contact support at https://evil.example" }).sendCode("a@b.test", signal()))).toEqual({ code: "failed" });
    expect(await outcome(() => answer({ error: "forbidden" }).sendCode("a@b.test", signal()))).toEqual({ code: "failed" });
  });

  test("an oversized error body is not buffered: the status alone decides", async () => {
    const huge = "x".repeat(2 * 1024 * 1024);
    const body = JSON.stringify({ error: "rate_limit", pad: huge });
    expect(await outcome(() => relay(() => new Response(body, { status: 500 })).sendCode("a@b.test", signal()))).toEqual({ code: "server" });
    expect(await outcome(() => relay(() => new Response(body, { status: 400 })).sendCode("a@b.test", signal()))).toEqual({ code: "failed" });
    expect(await outcome(() => relay(() => new Response(JSON.stringify({ pad: huge }), { status: 200 })).signIn("a@b.test", "1", signal()))).toEqual({ code: "server" });
  });

  test("a success that is not what the protocol says is a server problem", async () => {
    expect(await outcome(() => relay(() => new Response("not json", { status: 200 })).signIn("a@b.test", "123456", signal()))).toEqual({ code: "server" });
    expect(await outcome(() => relay(() => ok({ user: {} })).signIn("a@b.test", "123456", signal()))).toEqual({ code: "server" });
  });

  test("the health check reports a blocked host instead of 'unknown', and still reports an unreachable one as unknown", async () => {
    const blocked = relay(() => { throw code("ERR_ACCESS_DENIED"); });
    expect(await blocked.health(signal()).then(() => null, (error: unknown) => enrollmentProblem(error)))
      .toEqual({ code: "host_not_granted", host: "account.example.test" });
    const granted = provisioningRelay("wss://relay-staging-preview.6ah33l.apps.douni.one/ws", async () => { throw code("ERR_ACCESS_DENIED"); });
    expect(await granted.health(signal()).then(() => null, (error: unknown) => enrollmentProblem(error))).toEqual({ code: "blocked" });
    expect(await relay(() => { throw new TypeError("fetch failed"); }).health(signal())).toBe("unknown");
    expect(await relay(() => new Response("ok", { status: 200 })).health(signal())).toBe("ready");
  });
});

describe("changing the relay", () => {
  const run = (check: () => Promise<"ready" | "unavailable" | "unknown">) => {
    const calls: string[] = [];
    return {
      calls,
      result: changeRelay({
        entered: "relay.next.test", current: "wss://relay.old.test/ws", check,
        async signOut() { calls.push("signOut"); }, async save() { calls.push("save"); }, select() { calls.push("select"); },
      }).then(() => null, (error: unknown) => error),
    };
  };

  test("a blocked host is its own answer and changes nothing", async () => {
    const attempt = run(async () => { throw new EnrollmentFailure("blocked"); });
    const failure = await attempt.result;
    expect(failure).toBeInstanceOf(RelayChangeFailure);
    expect((failure as RelayChangeFailure).code).toBe("blocked");
    expect(attempt.calls).toEqual([]);
    expect(relayChangeFailureText(failure)).toBe("当前版本不允许连接这个服务器，没有做任何更改。");
  });

  test("any other check failure is still 'unreachable'", async () => {
    const failure = await run(async () => { throw new Error("secret-token-123"); }).result;
    expect((failure as RelayChangeFailure).code).toBe("unreachable");
  });

  test("a failure that is not the relay change's own uses the sign-in wording", () => {
    expect(relayChangeFailureText(new EnrollmentFailure("network"))).toBe(copy.network);
    expect(relayChangeFailureText(new TypeError("fetch failed"))).toBe(copy.network);
    expect(relayChangeFailureText(new Error("odd"))).toBe("更改未完成，请重试。");
  });
});

describe("a closed enrollment socket", () => {
  test("closeKind reads the close code the relay sends (apps/account/src/server.ts)", () => {
    expect(closeKind(1013, "message rate limit")).toBe("rate_limited");
    expect(closeKind(1013, "relay connection limit")).toBe("rate_limited");
    expect(closeKind(1013, "pair connection limit")).toBe("rate_limited");
    expect(closeKind(1012, "service restart")).toBe("server");
    expect(closeKind(1011, "relay operation failed")).toBe("server");
    expect(closeKind(1009, "message too large")).toBe("server");
    expect(closeKind(4403, "disabled")).toBe("account_disabled");
    expect(closeKind(4403, "revoked")).toBe("unknown");
    expect(closeKind(4401, "unauthorized")).toBe("unknown");
    for (const dropped of [1000, 1001, 1005, 1006, 1015]) expect(closeKind(dropped)).toBe("network");
  });

  function socketThatCloses(event: { code: number; reason: string } | "error") {
    const sent: string[] = [];
    const ws = {
      readyState: 1, onopen: null as null | (() => void), onclose: null as null | ((e: unknown) => void), onerror: null as null | (() => void),
      onmessage: null, send: (data: string) => { sent.push(data); setTimeout(() => event === "error" ? ws.onerror?.() : ws.onclose?.(event), 0); }, close() {},
    };
    return ws;
  }
  const connect = (event: { code: number; reason: string } | "error") => {
    const ws = socketThatCloses(event);
    const relay = provisioningRelay("wss://account.example.test/ws", async () => new Response(null), () => ws as unknown as WebSocket);
    const device = { device: "dev_test", sign: { seed: new Uint8Array(32) } };
    return relay.connect("acc_test", device as never, signal()).then(() => null, (error: unknown) => enrollmentProblem(error));
  };

  test("the relay shedding load is a rate limit with no number, a restart a server problem, a drop the network", async () => {
    expect(await connect({ code: 1013, reason: "relay connection limit" })).toEqual({ code: "rate_limited" });
    expect(await connect({ code: 1012, reason: "service restart" })).toEqual({ code: "server" });
    expect(await connect({ code: 1006, reason: "" })).toEqual({ code: "network" });
    expect(await connect({ code: 4403, reason: "disabled" })).toEqual({ code: "account_disabled" });
    expect(await connect({ code: 4401, reason: "unauthorized" })).toEqual({ code: "failed" });
    expect(await connect("error")).toEqual({ code: "network" });
  });
});

describe("the denial of a network capability", () => {
  test("only a network denial is one", () => {
    expect(isNetworkDenial(code("ERR_ACCESS_DENIED", "x", { permission: "network" }))).toBe(true);
    expect(isNetworkDenial(code("ERR_ACCESS_DENIED", "x", { permission: "files" }))).toBe(false);
    expect(isNetworkDenial(code("ERR_ACCESS_DENIED", "x"))).toBe(false);
    expect(isNetworkDenial(code("ERR_ACCESS_DENIED", "x"), true)).toBe(true);
    expect(isNetworkDenial(code("ERR_ACCESS_DENIED", "x", { permission: "files" }), true)).toBe(false);
    expect(isNetworkDenial(new Error("add its host to capabilities.network.hosts"))).toBe(true);
    expect(isNetworkDenial(new Error("fetch failed"))).toBe(false);
  });

  test("a file denial thrown from a transport call is still a network failure only if it is one: the host check is by permission", async () => {
    const files = provisioningRelay("wss://account.example.test/ws", async () => { throw code("ERR_ACCESS_DENIED", "denied", { permission: "files" }); });
    const result = await files.sendCode("a@b.test", signal()).then(() => null, (error: unknown) => enrollmentProblem(error));
    expect(result).toEqual({ code: "network" });
  });
});

describe("the app log", () => {
  function logged(error: unknown, stage = "relay.sendCode"): string {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
    try { logEnrollmentError(stage, error); } finally { console.error = original; }
    return lines.join("\n");
  }

  test("one line with the stage, the real cause and the class", () => {
    const line = logged(new EnrollmentFailure("blocked", { cause: code("ERR_ACCESS_DENIED", "network request to `https://account.example.test/path?token=abc` is not granted") }));
    expect(line).toContain("enrollment relay.sendCode failed: EnrollmentFailure");
    expect(line).toContain("cause=Error code=ERR_ACCESS_DENIED");
    expect(line).toContain("class=blocked");
  });

  test("no address, URL or opaque token reaches the log", () => {
    const line = logged(new Error("failed for person@example.test at https://account.example.test/a?otp=123456 id " + "a".repeat(40)));
    for (const leaked of ["person", "example.test", "otp=", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) expect(line).not.toContain(leaked);
    expect(line).toContain("class=unknown");
  });

  test("a cancel is not logged, a timeout is", () => {
    expect(logged(named("AbortError"))).toBe("");
    expect(logged(named("TimeoutError", "timed out"))).toContain("class=network");
  });

  test("a store failure keeps the format the existing diagnostics test reads", () => {
    expect(logged(new Error("STORE_CREDENTIAL_LOCKED"), "identity.load")).toMatch(/enrollment identity\.load failed: Error: STORE_CREDENTIAL_LOCKED/);
  });

  test("redaction", () => {
    expect(redactForLog("a@b.test https://h.test/p?q=1 ok")).toBe("[email] [url] ok");
    expect(describeError("person@example.test")).toBe("non-error: [email]");
    expect(redactForLog("connect to account.example.test:8443 and 10.0.0.7:80")).toBe("connect to [host] and [ip]");
    expect(redactForLog("code 7QK4-M2XD-9PRA-H3VN and 123456")).toBe("code [code] and [digits]");
    expect(redactForLog("ERR_ACCESS_DENIED STORE_CREDENTIAL_LOCKED")).toBe("ERR_ACCESS_DENIED STORE_CREDENTIAL_LOCKED");
  });

  test("name and code are redacted too", () => {
    const line = describeError(Object.assign(new Error("m"), { name: "x@y.test", code: "host.example.test" }));
    expect(line).not.toContain("y.test");
    expect(line).not.toContain("example");
  });
});

describe("the build's network grant", () => {
  test("a host entry without a port grants every port; one with a port grants that port only", async () => {
    const { grantsEndpoint } = await import("../../apps/client/src/enrollment/network-grant");
    const hosts = ["relay.example.test", "127.0.0.1", "localhost", "pinned.example.test:8443"];
    expect(grantsEndpoint(new URL("ws://127.0.0.1:8787/ws"), hosts)).toBe(true);
    expect(grantsEndpoint(new URL("ws://LOCALHOST:1/ws"), hosts)).toBe(true);
    expect(grantsEndpoint(new URL("wss://relay.example.test/ws"), hosts)).toBe(true);
    expect(grantsEndpoint(new URL("wss://pinned.example.test:8443/ws"), hosts)).toBe(true);
    expect(grantsEndpoint(new URL("wss://pinned.example.test/ws"), hosts)).toBe(false);
    expect(grantsEndpoint(new URL("ws://127.0.0.2:8787/ws"), hosts)).toBe(false);
    expect(grantsEndpoint(new URL("wss://sub.relay.example.test/ws"), hosts)).toBe(false);
    // The development manifest itself: the default staging relay and loopback.
    expect(grantsEndpoint(new URL("ws://127.0.0.1:8787/ws"))).toBe(true);
    expect(grantsEndpoint(new URL("ws://localhost:8787/ws"))).toBe(true);
    expect(grantsEndpoint(new URL("wss://account.example.test/ws"))).toBe(false);
  });
});
