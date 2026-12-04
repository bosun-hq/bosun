import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { composerSendNotice, logSendFailure } from "../../apps/client/src/commands/send-errors";

const SECRET_TEXT = "confidential-draft-body-921";
const FAKE_DEVICE = "dev_abcdefghijklmnop1234567890";

describe("revoked-device send error notices (#921)", () => {
  test("distinguishes verified revoked recipient, retired sending device, and unsigned relay notice", () => {
    const recipientUnsent = composerSendNotice(new ProtocolError("recipient_revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), false);
    const recipientUnknown = composerSendNotice(new ProtocolError("recipient_revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), true);
    const senderUnsent = composerSendNotice(new ProtocolError("sender_revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), false);
    const senderUnknown = composerSendNotice(new ProtocolError("sender_revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), true);
    const retiredSender = composerSendNotice(new ProtocolError("retired_sender", `${FAKE_DEVICE}: ${SECRET_TEXT}`), true);
    const relayNoticeTrue = composerSendNotice(new ProtocolError("revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), true);
    const relayNoticeFalse = composerSendNotice(new ProtocolError("revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), false);
    const relayAlias = composerSendNotice(new ProtocolError("relay_revoked", `${FAKE_DEVICE}: ${SECRET_TEXT}`), false);

    // All three categories produce distinct copy.
    expect(new Set([recipientUnsent, senderUnsent, relayNoticeTrue]).size).toBe(3);
    expect(new Set([recipientUnknown, senderUnknown, retiredSender, relayNoticeTrue]).size).toBe(4);

    // Verified revoked recipient.
    expect(recipientUnsent).toContain("接收机器");
    expect(recipientUnsent).toContain("未发送");
    expect(recipientUnsent).toContain("复制");
    expect(recipientUnknown).toContain("接收机器");
    expect(recipientUnknown).toContain("未知");
    expect(recipientUnknown).toContain("复制");
    expect(composerSendNotice(new ProtocolError("revoked_device", FAKE_DEVICE), false)).toBe(recipientUnsent);
    expect(composerSendNotice(new ProtocolError("revoked_device", FAKE_DEVICE), true)).toBe(recipientUnknown);

    // Retired / revoked sending device.
    expect(senderUnsent).toContain("当前设备");
    expect(senderUnsent).toContain("未发送");
    expect(senderUnsent).toContain("复制");
    expect(senderUnknown).toContain("当前设备");
    expect(senderUnknown).toContain("未知");
    expect(senderUnknown).toContain("复制");
    expect(retiredSender).toContain("原发送设备");
    expect(retiredSender).toContain("未知");
    expect(retiredSender).toContain("复制");

    // Unsigned relay revocation notice ALWAYS preserves unknown state and flags it as unverified.
    expect(relayNoticeTrue).toBe(relayNoticeFalse);
    expect(relayNoticeTrue).toBe(relayAlias);
    expect(relayNoticeTrue).toContain("中继");
    expect(relayNoticeTrue).toContain("未验证");
    expect(relayNoticeTrue).toContain("未知");
    expect(relayNoticeTrue).toContain("复制");

    // No notice leaks raw device IDs or message plaintext.
    for (const notice of [recipientUnsent, recipientUnknown, senderUnsent, senderUnknown, retiredSender, relayNoticeTrue]) {
      expect(notice).toBeTruthy();
      expect(notice).not.toContain(FAKE_DEVICE);
      expect(notice).not.toContain("dev_");
      expect(notice).not.toContain(SECRET_TEXT);
    }
  });

  test("logSendFailure emits bounded revocation kinds without exception text or device IDs", () => {
    const logged: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => { logged.push(args); };
    try {
      for (const code of ["recipient_revoked", "sender_revoked", "retired_sender", "revoked", "relay_revoked"] as const) {
        logSendFailure(new ProtocolError(code, `${FAKE_DEVICE} ${SECRET_TEXT}`), "cmd_921_fixture");
      }
    } finally {
      console.warn = original;
    }
    expect(logged.map(args => args[1])).toEqual([
      { kind: "recipient_revoked", commandId: "cmd_921_fixture" },
      { kind: "sender_revoked", commandId: "cmd_921_fixture" },
      { kind: "retired_sender", commandId: "cmd_921_fixture" },
      { kind: "revoked", commandId: "cmd_921_fixture" },
      { kind: "relay_revoked", commandId: "cmd_921_fixture" },
    ]);
    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain(FAKE_DEVICE);
    expect(serialized).not.toContain(SECRET_TEXT);
  });
});
