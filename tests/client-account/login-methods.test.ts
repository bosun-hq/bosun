// The 登录方式 page's rules (#302): failure classification and wording, the last-method guard, the two-step email change, port gating and
// the recovery code's handling. apps/client is ignored by `bun test` (bunfig.toml), so the pure decisions are covered here, where CI
// collects them; the page itself is driven by apps/client/LoginMethods.test.tsx.
import { describe, expect, spyOn, test } from "bun:test";
import { fakeLoginMethods, sampleMethods } from "../../apps/client/src/data/fakeLoginMethods";
import {
  back, classifyLoginMethodsError, confirmBlocked, confirmed, confirmFailed, confirming, editAddress, editCode, emailChangeDirty, emailChangeStart,
  isDefinite, lastUsedText, LoginMethodsFailure, loginMethodsErrorText, methodMeta, passkeyName,
  regenerationClosable, regenerationDirty, regenerationHoldsWindow, removableMethods, removalDecision, resendSeconds, resent, sendBlocked, sendFailed, sending, sent, wipeGroups,
  type EmailChange, type LoginMethod, type LoginMethodsFailureKind, type LoginMethodsAction,
} from "../../apps/client/src/enrollment/login-methods";
import { holdModal, modalHeld } from "../../apps/client/src/ui/modalGuard";

const methods = sampleMethods();
const pk = (id: string): LoginMethod => ({ kind: "passkey", id, name: id });
const gh: LoginMethod = { kind: "github", id: "github", login: "demo-gh" };
const email: LoginMethod = { kind: "email", id: "email", address: "user@example.test" };

describe("failure classification", () => {
  test("a typed failure keeps its kind", () => {
    expect(classifyLoginMethodsError(new LoginMethodsFailure("last_method"))).toBe("last_method");
  });
  test("the server's last-method refusal in its spellings maps to last_method", () => {
    for (const code of ["last_method", "LAST_LOGIN_METHOD", "cannot-remove-last-method", "lastAuthMethod"]) {
      expect(classifyLoginMethodsError(Object.assign(new Error("x"), { code }))).toBe("last_method");
    }
    expect(classifyLoginMethodsError({ kind: "last_method" })).toBe("last_method");
  });
  test("code, expiry, address, rate and session refusals", () => {
    const table: [object, LoginMethodsFailureKind][] = [
      [{ code: "INVALID_OTP" }, "invalid_code"], [{ code: "otp_expired" }, "expired_code"], [{ code: "invalid_email" }, "invalid_email"],
      [{ code: "same_email" }, "same_email"], [{ code: "email_in_use" }, "email_in_use"], [{ status: 429 }, "rate_limited"],
      [{ code: "too_many_attempts" }, "rate_limited"], [{ status: 401 }, "reauth_required"], [{ name: "NotAllowedError" }, "cancelled"],
      [{ name: "AbortError" }, "cancelled"], [{ code: "NOT_FOUND" }, "gone"],
    ];
    for (const [input, kind] of table) expect(classifyLoginMethodsError(input)).toBe(kind);
  });
  test("anything else is unknown, and a message is never read", () => {
    expect(classifyLoginMethodsError(new Error("last_method"))).toBe("unknown");
    expect(classifyLoginMethodsError("last_method")).toBe("unknown");
    expect(classifyLoginMethodsError(null)).toBe("unknown");
  });
  test("only a lost or unreadable reply is uncertain", () => {
    for (const kind of ["unknown", "offline"] as const) expect(isDefinite(kind)).toBe(false);
    for (const kind of ["last_method", "invalid_code", "expired_code", "rate_limited", "reauth_required", "cancelled"] as const) expect(isDefinite(kind)).toBe(true);
  });
  test("every kind and action has honest wording that never claims success and never carries a value", () => {
    const kinds: LoginMethodsFailureKind[] = ["last_method", "invalid_code", "expired_code", "invalid_email", "same_email", "email_in_use", "rate_limited", "reauth_required", "offline", "cancelled", "unsupported", "gone", "unknown"];
    const actions: LoginMethodsAction[] = ["list", "add", "remove", "unlink", "send", "confirm", "regenerate", "save"];
    for (const kind of kinds) for (const action of actions) {
      const text = loginMethodsErrorText(kind, action);
      if (kind === "cancelled") { expect(text).toBe(""); continue; }
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/成功|已更改|已删除|已添加|已生成/);
    }
    // An uncertain outcome says it may have been applied and points at the list; the lost regeneration says the old code may be gone.
    expect(loginMethodsErrorText("unknown", "remove")).toContain("可能已经删除");
    expect(loginMethodsErrorText("offline", "confirm")).toContain("可能已经更改");
    expect(loginMethodsErrorText("unknown", "regenerate")).toContain("旧恢复码不受影响");
  });
  test("re-authentication wording never tells the person to sign out (a single-device account would lose its identity)", () => {
    const text = loginMethodsErrorText("reauth_required", "remove");
    expect(text).toBe("需要重新验证身份，请稍后再试。");
    expect(text).not.toMatch(/退出|登出|重新登录/);
  });
  test("a method that is already gone reads as gone, not as unsupported", () => {
    expect(loginMethodsErrorText("gone", "remove")).toContain("已经不存在");
    expect(loginMethodsErrorText("gone", "remove")).not.toContain("不支持");
    expect(isDefinite("gone")).toBe(true);
  });
});

describe("the last-method guard", () => {
  test("the primary email does not count: it is changed, never removed", () => {
    expect(removableMethods([email, pk("a"), gh]).map(method => method.id)).toEqual(["a", "github"]);
  });
  test("removing the only passkey or the only GitHub is refused", () => {
    expect(removalDecision([email, pk("a")], "a")).toBe("last");
    expect(removalDecision([email, gh], "github")).toBe("last");
  });
  test("with two removable methods either may go", () => {
    expect(removalDecision([email, pk("a"), pk("b")], "a")).toBe("ok");
    expect(removalDecision([email, pk("a"), gh], "github")).toBe("ok");
    expect(removalDecision([email, pk("a"), gh], "a")).toBe("ok");
  });
  test("an id the list does not have is missing, never allowed", () => {
    expect(removalDecision([email, pk("a"), pk("b")], "zzz")).toBe("missing");
    expect(removalDecision([], "a")).toBe("missing");
    expect(removalDecision([email], "email")).toBe("missing");
  });
  test("the service refuses the same removal even when the client's list was stale", async () => {
    const port = fakeLoginMethods({ methods: [email, pk("a")] });
    await expect(port.removePasskey("a")).rejects.toMatchObject({ kind: "last_method" });
    expect(port.methods().map(method => method.id)).toEqual(["email", "a"]);
    const github = fakeLoginMethods({ methods: [email, gh] });
    await expect(github.unlinkGitHub()).rejects.toMatchObject({ kind: "last_method" });
  });
});

describe("the two-step email change", () => {
  const typed = (address: string): EmailChange => editAddress(emailChangeStart(), address);
  test("step 1 holds the typed address; nothing is sent for a malformed or unchanged one", () => {
    expect(sendBlocked(typed(""), "a@b.co")).toBe("invalid");
    expect(sendBlocked(typed("nope"), "a@b.co")).toBe("invalid");
    expect(sendBlocked(typed("A@B.co"), "a@b.co")).toBe("same");
    expect(sendBlocked(typed(" new@b.co "), "a@b.co")).toBeNull();
  });
  test("sending locks the step, a failure reopens it with its line, success moves to the code step with the countdown", () => {
    const busy = sending(typed("new@b.co"));
    expect(busy).toMatchObject({ step: "address", busy: true });
    expect(sendBlocked(busy, undefined)).toBe("busy");
    expect(editAddress(busy, "other@b.co")).toBe(busy);
    expect(sendFailed(busy, "line")).toMatchObject({ step: "address", busy: false, error: "line", address: "new@b.co" });
    const code = sent(busy, 1_000);
    expect(code).toMatchObject({ step: "code", address: "new@b.co", code: "", resendAt: 61_000, busy: false });
    expect(resendSeconds(code, 1_000)).toBe(60);
    expect(resendSeconds(code, 31_500)).toBe(30);
    expect(resendSeconds(code, 99_000)).toBe(0);
  });
  test("the service's resend delay wins over the default", () => {
    expect(sent(sending(typed("new@b.co")), 0, 15_000)).toMatchObject({ resendAt: 15_000 });
  });
  test("the code takes six digits only; 确认更改 needs all six", () => {
    let state = sent(sending(typed("new@b.co")), 0);
    expect(confirmBlocked(state)).toBe(true);
    state = editCode(state, "12a3-45");
    expect(state).toMatchObject({ code: "12345" });
    expect(confirmBlocked(state)).toBe(true);
    state = editCode(state, "1234567");
    expect(state).toMatchObject({ code: "123456" });
    expect(confirmBlocked(state)).toBe(false);
  });
  test("a refused code keeps the step, clears the digits and shows the line; a resend clears them and restarts the countdown", () => {
    const entered = editCode(sent(sending(typed("new@b.co")), 0), "123456");
    const busy = confirming(entered);
    expect(confirmBlocked(busy)).toBe(true);
    expect(editCode(busy, "000000")).toBe(busy);
    expect(back(busy)).toBe(busy);
    const failed = confirmFailed(busy, "验证码不正确，请检查后重试。");
    expect(failed).toMatchObject({ step: "code", code: "", busy: false, error: "验证码不正确，请检查后重试。", address: "new@b.co" });
    expect(resent(failed, 90_000)).toMatchObject({ code: "", resendAt: 150_000 });
    expect(resent(failed, 90_000)).not.toHaveProperty("error");
  });
  test("上一步 keeps the address and discards the code step", () => {
    const state = editCode(sent(sending(typed("new@b.co")), 0), "12");
    expect(back(state)).toEqual({ step: "address", address: "new@b.co", busy: false });
  });
  test("only an accepted code reaches done", () => {
    const state = confirming(editCode(sent(sending(typed("new@b.co")), 0), "123456"));
    expect(confirmed(state)).toEqual({ step: "done", address: "new@b.co" });
    expect(confirmed(typed("new@b.co"))).toMatchObject({ step: "address" });
  });
  test("closing asks once an address was typed or a code was sent", () => {
    expect(emailChangeDirty(emailChangeStart())).toBe(false);
    expect(emailChangeDirty(typed("  "))).toBe(false);
    expect(emailChangeDirty(typed("n"))).toBe(true);
    expect(emailChangeDirty(sent(sending(typed("new@b.co")), 0))).toBe(true);
  });
  test("the fake service changes the address only after the right code, and never records a code or address in its calls", async () => {
    const port = fakeLoginMethods();
    await port.startChangeEmail("new@b.co");
    await expect(port.confirmChangeEmail("new@b.co", "000000")).rejects.toMatchObject({ kind: "invalid_code" });
    expect((await port.listMethods()).find(method => method.kind === "email")).toMatchObject({ address: "user@example.test" });
    await port.confirmChangeEmail("new@b.co", "123456");
    expect((await port.listMethods()).find(method => method.kind === "email")).toMatchObject({ address: "new@b.co" });
    const log = JSON.stringify(port.calls);
    for (const secret of ["new@b.co", "123456", "000000"]) expect(log).not.toContain(secret);
  });
});

describe("what the rows say", () => {
  const now = new Date(2026, 10, 30, 12, 0).getTime();
  test("a field the service did not report is left out", () => {
    expect(methodMeta({ kind: "email", id: "e", address: "a@b.co" }, now)).toBe("用验证码登录");
    expect(methodMeta({ kind: "github", id: "g", login: "x" }, now)).toBe("用 GitHub 账号登录");
    expect(methodMeta({ kind: "passkey", id: "p" }, now)).toBe("");
  });
  test("the board's wording", () => {
    expect(methodMeta({ kind: "email", id: "e", address: "a@b.co", addedAt: new Date(2026, 8, 3).getTime() }, now)).toBe("用验证码登录 · 添加于 9 月 3 日");
    expect(methodMeta({ kind: "github", id: "g", login: "x", linkedAt: new Date(2026, 9, 12).getTime() }, now)).toBe("用 GitHub 账号登录 · 关联于 10 月 12 日");
    expect(methodMeta({ kind: "passkey", id: "p", createdOn: { name: "Mac mini", thisDevice: true }, lastUsedAt: new Date(2026, 10, 30, 9, 12).getTime() }, now))
      .toBe("在这台 Mac mini 上创建 · 上次使用：今天 09:12");
    expect(methodMeta({ kind: "passkey", id: "p", createdOn: { name: "MacBook Pro" }, lastUsedAt: new Date(2026, 10, 20).getTime() }, now))
      .toBe("在 MacBook Pro 上创建 · 上次使用：11 月 20 日");
  });
  test("today and other days", () => {
    expect(lastUsedText(new Date(2026, 10, 30, 0, 5).getTime(), now)).toBe("今天 00:05");
    expect(lastUsedText(new Date(2026, 10, 29, 23, 59).getTime(), now)).toBe("11 月 29 日");
  });
  test("an unnamed passkey is called 通行密钥", () => {
    expect(passkeyName({})).toBe("通行密钥");
    expect(passkeyName({ name: "  " })).toBe("通行密钥");
    expect(passkeyName({ name: "1Password" })).toBe("1Password");
  });
});

describe("port gating", () => {
  test("a client that cannot run WebAuthn says so and the page hides 添加通行密钥", () => {
    expect(fakeLoginMethods({ canAddPasskey: false }).canAddPasskey).toBe(false);
    expect(fakeLoginMethods().canAddPasskey).toBe(true);
  });
  test("a cancelled system window is not a failure, and nothing is added", async () => {
    const port = fakeLoginMethods();
    const controller = new AbortController();
    controller.abort();
    await expect(port.addPasskey(controller.signal)).rejects.toMatchObject({ kind: "cancelled" });
    expect(port.methods()).toHaveLength(methods.length);
  });
});

describe("the recovery code", () => {
  test("a code that exists cannot be dismissed until saved; only a failed confirmation offers a way out, and that asks first", () => {
    expect(regenerationClosable("confirm")).toBe(true);
    for (const phase of ["generating", "show", "saving"] as const) expect(regenerationClosable(phase)).toBe(false);
    expect(regenerationClosable("show", true)).toBe(true);
    // Never while a confirmation is in flight.
    expect(regenerationClosable("saving", true)).toBe(false);
    expect(regenerationDirty("confirm")).toBe(false);
    expect(regenerationDirty("show")).toBe(true);
    expect(regenerationDirty("saving")).toBe(true);
  });
  test("the window is held from the moment a code is being made until the dialog is back to its warning", () => {
    expect(regenerationHoldsWindow("confirm")).toBe(false);
    for (const phase of ["generating", "show", "saving"] as const) expect(regenerationHoldsWindow(phase)).toBe(true);
  });
  test("a holding dialog blocks the window until released, once, and holds nest", () => {
    expect(modalHeld()).toBe(false);
    const first = holdModal();
    const second = holdModal();
    expect(modalHeld()).toBe(true);
    first();
    first();
    expect(modalHeld()).toBe(true);
    second();
    expect(modalHeld()).toBe(false);
  });
  test("closing clears the groups in place, best effort, and a frozen array is left alone without throwing", async () => {
    const port = fakeLoginMethods();
    const issued = await port.regenerateRecoveryCode();
    expect(issued.groups).toHaveLength(8);
    expect(issued.groups.every(group => group.length === 4)).toBe(true);
    wipeGroups(issued.groups);
    expect(issued.groups.every(group => group === "")).toBe(true);
    expect(port.lastGroups().every(group => group === "")).toBe(true);
    const frozen = Object.freeze(["ABCD"]) as unknown as string[];
    expect(() => wipeGroups(frozen)).not.toThrow();
    wipeGroups(undefined);
  });
  test("the new code is staged: it replaces the old one only when confirmSaved succeeds", async () => {
    const port = fakeLoginMethods({ failNext: { save: "offline" } });
    expect(port.recovery()).toBe("old");
    const issued = await port.regenerateRecoveryCode();
    // Unmounting at this point (nothing confirmed) leaves the account on its old code.
    expect(port.recovery()).toBe("staged");
    await expect(issued.confirmSaved()).rejects.toMatchObject({ kind: "offline" });
    expect(port.recovery()).toBe("staged");
    await issued.confirmSaved();
    expect(port.recovery()).toBe("new");
  });
  test("a failed regeneration is uncertain, and says the old code is unaffected", () => {
    expect(isDefinite(classifyLoginMethodsError(new Error("boom")))).toBe(false);
    expect(loginMethodsErrorText("unknown", "regenerate")).toContain("旧恢复码不受影响");
  });
  test("a failed confirmation tells the person what to do: save the new code, retry, or leave", () => {
    const text = loginMethodsErrorText("offline", "save");
    for (const part of ["复制、保存或打印", "继续重试", "离开", "恢复码一栏", "旧恢复码可能已经失效"]) expect(text).toContain(part);
  });
  test("a full recovery flow, including every failure path, writes nothing to the console and carries the code nowhere", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(name => spyOn(console, name).mockImplementation(() => {}));
    try {
      const port = fakeLoginMethods({ failNext: { regenerate: "offline", save: "unknown" }, applyThenFail: { save: "offline" } });
      await expect(port.regenerateRecoveryCode()).rejects.toBeDefined();
      const issued = await port.regenerateRecoveryCode();
      const code = issued.groups.join("");
      const texts: string[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await issued.confirmSaved(); } catch (failure) { texts.push(loginMethodsErrorText(classifyLoginMethodsError(failure), "save")); }
      }
      expect(port.recovery()).toBe("new");
      for (const kind of ["unknown", "offline", "rate_limited", "reauth_required", "gone", "last_method"] as const) {
        for (const action of ["regenerate", "save", "remove"] as const) texts.push(loginMethodsErrorText(kind, action));
      }
      // Neither the wording, the call log nor anything the flow wrote anywhere carries the code.
      for (const group of issued.groups) {
        expect(JSON.stringify(port.calls)).not.toContain(group);
        for (const text of texts) expect(text).not.toContain(group);
      }
      wipeGroups(issued.groups);
      expect(code.length).toBe(32);
      await port.listMethods();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
});

describe("the production seam's kinds, wording and phases", () => {
  test("the kinds the real service and the rotation can give have wording of their own, and none is the uncertain line", () => {
    const kinds: LoginMethodsFailureKind[] = ["forbidden", "invalid_passkey", "method_limit", "invalid_recovery_code", "recovery_pending", "conflict", "unsupported"];
    for (const kind of kinds) {
      expect(isDefinite(kind)).toBe(true);
      expect(loginMethodsErrorText(kind, "regenerate")).not.toBe(loginMethodsErrorText("unknown", "regenerate"));
    }
    expect(loginMethodsErrorText("unsupported", "list")).toContain("请更新服务器");
  });
  test("a wrong typed code and a wrong current code read differently", () => {
    expect(loginMethodsErrorText("invalid_recovery_code", "save")).toContain("不一致");
    expect(loginMethodsErrorText("invalid_recovery_code", "regenerate")).toContain("当前恢复码");
  });
  test("the codes the rotation and the service spell are classified without reading a message", () => {
    expect(classifyLoginMethodsError({ code: "bad_recovery_code" })).toBe("invalid_recovery_code");
    expect(classifyLoginMethodsError({ code: "recovery_pending" })).toBe("recovery_pending");
    expect(classifyLoginMethodsError({ code: "invalid_passkey" })).toBe("invalid_passkey");
    expect(classifyLoginMethodsError({ code: "method_limit" })).toBe("method_limit");
    expect(classifyLoginMethodsError({ code: "forbidden" })).toBe("forbidden");
  });
  test("the verify step before generating is closable and holds nothing; the code step holds the window", () => {
    expect(regenerationClosable("verify")).toBe(true);
    expect(regenerationHoldsWindow("verify")).toBe(false);
    expect(regenerationDirty("verify")).toBe(false);
    expect(regenerationHoldsWindow("generating")).toBe(true);
    expect(regenerationClosable("generating")).toBe(false);
  });
  test("an email that cannot sign in or be changed says only what is known", () => {
    expect(methodMeta({ kind: "email", id: "e", address: "a@b.co", canSignIn: false }, Date.now())).toBe("");
    expect(methodMeta({ kind: "email", id: "e", address: "a@b.co", canSignIn: true }, Date.now())).toBe("用验证码登录");
  });
  test("the fake keeps the old flow when no step-up is configured and the new one when it is", async () => {
    const plain = fakeLoginMethods();
    expect(plain.reauth).toBeUndefined();
    expect(plain.recoveryStepUp).toBeUndefined();
    expect(plain.probe).toBeUndefined();
    const strict = fakeLoginMethods({ reauth: { email: "a@b.co" }, stepUp: { email: "a@b.co" }, support: "supported" });
    expect(await strict.probe!()).toBe("supported");
    await expect(strict.listMethods()).rejects.toMatchObject({ kind: "reauth_required" });
    await strict.reauth!.verifyCode("a@b.co", "123456");
    expect((await strict.listMethods()).length).toBeGreaterThan(0);
    await expect(strict.regenerateRecoveryCode({ currentCode: "nope", email: "a@b.co", otp: "123456" })).rejects.toMatchObject({ kind: "invalid_recovery_code" });
  });
});
