import { expect, test } from "bun:test";
import { loginMethodsPort, loginMethodsOf, removalDecision, type LoginMethodsFailure } from "./login-methods.ts";

const list = {
  account: "acc", name: " Koya ", email: { address: "a@example.test", canChange: true, canSignIn: true },
  passkeys: [{ id: "k", name: null, createdAt: 5 }], github: [{ id: "g", linkedAt: 7 }], google: [], canLink: { github: true, google: true },
};

test("the service's list becomes rows; an older server names no Google and doesn't say what it can link", () => {
  expect(loginMethodsOf(list)).toEqual({
    name: "Koya", linkable: ["github", "google"], methods: [
      { kind: "email", id: "email", address: "a@example.test", canChange: true, canSignIn: true },
      { kind: "passkey", id: "k", createdAt: 5 },
      { kind: "github", id: "g", linkedAt: 7 },
    ],
  });
  const { google: _, canLink: __, name: ___, ...old } = list;
  expect(loginMethodsOf(old)).toMatchObject({ methods: [{}, {}, { kind: "github" }] });
  expect(loginMethodsOf(old).linkable).toBeUndefined();
  expect(loginMethodsOf({ ...list, canLink: { github: true, google: false } }).linkable).toEqual(["github"]);
});

test("a refusal says what happened, and only a lost connection is offline", async () => {
  let answer: { status: number; body: unknown } | Error = { status: 200, body: list };
  const port = loginMethodsPort({
    email: () => undefined, opensLinks: false,
    request: async () => { if (answer instanceof Error) throw answer; return answer; },
  });
  const kind = async (status: number, body: unknown, run: () => Promise<unknown> = () => port.unlink("github", "g")) => {
    answer = { status, body };
    return run().then(() => "ok", (error: LoginMethodsFailure) => error.kind);
  };
  expect(await kind(409, { error: "last_method" })).toBe("last_method");
  expect(await kind(403, { error: "reauth_required" })).toBe("reauth_required");
  expect(await kind(401, { error: "unauthorized" })).toBe("reauth_required");
  expect(await kind(403, { error: "forbidden" })).toBe("forbidden");
  expect(await kind(429, { error: "rate_limit" })).toBe("rate_limited");
  expect(await kind(404, null)).toBe("unsupported");
  expect(await kind(404, { error: "not_found" })).toBe("gone");
  expect(await kind(200, null, () => port.list())).toBe("unsupported");
  expect(await kind(400, { error: "invalid" }, () => port.startChangeEmail("x"))).toBe("invalid_email");
  expect(await kind(400, { error: "invalid_code" }, () => port.verifyCode("a@example.test", "1"))).toBe("invalid_code");
  answer = new Error("socket");
  expect(await port.list().catch((error: LoginMethodsFailure) => error.kind)).toBe("offline");
  answer = { status: 200, body: { url: "javascript:alert(1)" } };
  expect(await port.link("github")).toBeUndefined();
});

test("the last way in cannot go, unless the e-mail address signs in too", () => {
  const github = { kind: "github", id: "g" } as const;
  const email = { kind: "email", id: "email", address: "a@example.test" } as const;
  expect(removalDecision([{ ...email, canSignIn: false }, github], "g")).toBe("last");
  expect(removalDecision([{ ...email, canSignIn: true }, github], "g")).toBe("ok");
  expect(removalDecision([{ ...email, canSignIn: false }, github, { kind: "google", id: "o" }], "g")).toBe("ok");
});
