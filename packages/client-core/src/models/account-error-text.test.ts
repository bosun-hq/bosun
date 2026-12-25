import { expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { AccountHttpError } from "../web-account.ts";
import { accountErrorText, isNoSponsorError } from "./account-error-text.ts";

test("an account error is told by its code, whichever way it came", () => {
  const ways = [
    new AccountHttpError("invalid_otp", "Account HTTP error: HTTP 400", 400),
    new AccountHttpError("http_error", "Invalid OTP", 400),
    new AccountHttpError("INVALID_OTP", '{"code":"INVALID_OTP"}', 400),
  ];
  for (const err of ways) expect(accountErrorText(err, "失败")).toContain("验证码不对");
  expect(isNoSponsorError(new AccountHttpError("http_error", "no_sponsor", 409))).toBe(true);
  expect(isNoSponsorError(new AccountHttpError("no_sponsor", "HTTP 409", 409))).toBe(true);
  expect(isNoSponsorError(new Error("no_sponsor"))).toBe(false);
});

test("a sentence for the person is kept, and nothing raw comes through", () => {
  expect(accountErrorText(new ProtocolError("x", "账号或服务器地址已变更"), "失败")).toBe("账号或服务器地址已变更");
  for (const raw of [
    new Error('Account service returned HTTP 409: {"error":"没有"}'),
    new AccountHttpError("http_error", "请求失败 (404)", 404),
    new Error("Relay error: WebSocket transport error: Broken pipe (os error 32)"),
    "text",
  ]) {
    expect(accountErrorText(raw, "失败")).toBe("失败");
  }
  expect(accountErrorText(new TypeError("Failed to fetch"), "失败")).toContain("连不上服务器");
  expect(accountErrorText(new AccountHttpError("http_error", "Bad gateway", 502), "失败")).toContain("暂时不可用");
  expect(accountErrorText(new AccountHttpError("rate_limit", "请求失败 (429)", 429), "失败")).toContain("太频繁");
});
