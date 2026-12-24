import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  clearActivePendingOtp,
  clearAllPendingOtp,
  createPendingOtpRecord,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  OTP_RETRY_COOLDOWN_STORAGE_KEY,
  PENDING_OTP_STORAGE_KEY,
  savePendingOtp,
  setPersistedSessionHint,
} from "@bosun/client-core";
import { App } from "./App.tsx";
import { SignInScreen } from "./screens/SignInScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  clearAllPendingOtp();
  setPersistedSessionHint(false);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  fireEvent(window, new Event("resize"));
}

describe("Shared Web Login UX, Skeleton Session Check & Pending OTP Cooldown", () => {
  it("renders delayed layout-matched auth & workspace skeletons during session check (no static full-screen checking text) and supports stall recovery", async () => {
    vi.useFakeTimers();
    setViewportWidth(1280);

    // 1. Fresh user (no session hint): auth-card skeleton while authStore lookup is pending.
    let resolveAuthCheck!: (val: unknown) => void;
    const pendingStore = new MemoryLocalStore();
    pendingStore.getSetting = () => new Promise(res => {
      resolveAuthCheck = res;
    });

    const { unmount } = render(
      <App authServices={{ authStore: pendingStore, keyStore: new MemoryDeviceKeyStore() }} />,
    );
    const checking = screen.getByTestId("auth-checking");
    expect(checking).toHaveClass("bosun-boot-skeleton--auth");
    expect(checking.getAttribute("data-layout")).toBe("workflow-left");
    expect(screen.getByTestId("auth-checking-workflow")).toBeTruthy();
    expect(checking.textContent).not.toContain("正在验证会话");
    expect(screen.queryByTestId("bosun-app-shell")).toBeNull();

    // Advance past 6.5s stall threshold -> recovery controls appear and Go to Sign-In exits cleanly.
    await act(async () => {
      vi.advanceTimersByTime(6_600);
    });
    expect(screen.getByTestId("auth-checking-slow")).toBeTruthy();
    fireEvent.click(screen.getByText("前往登录"));
    expect(screen.getByTestId("signin-screen")).toBeTruthy();

    // Late resolution of the cancelled check must NOT overwrite SignInScreen.
    await act(async () => {
      resolveAuthCheck(null);
    });
    expect(screen.getByTestId("signin-screen")).toBeTruthy();
    unmount();

    // 2. Returning signed-in hint: desktop workspace-shaped skeleton (still zero real workspace data!).
    setPersistedSessionHint(true);
    const pendingStore2 = new MemoryLocalStore();
    pendingStore2.getSetting = () => new Promise(() => {});
    const { unmount: unmount2 } = render(
      <App authServices={{ authStore: pendingStore2, keyStore: new MemoryDeviceKeyStore() }} />,
    );
    expect(screen.getByTestId("auth-checking")).toHaveClass("bosun-boot-skeleton--desktop");
    expect(screen.queryByTestId("bosun-app-shell")).toBeNull();
    unmount2();

    // 3. Mobile 390px returning hint: mobile shell skeleton.
    setViewportWidth(390);
    render(<App authServices={{ authStore: pendingStore2, keyStore: new MemoryDeviceKeyStore() }} />);
    expect(screen.getByTestId("auth-checking")).toHaveClass("bosun-boot-skeleton--mobile");
  });

  it("keeps OTP step visible on reload without flashing skeleton, sanitizes paste, enforces 60s countdown, and never stores OTP digits", async () => {
    setViewportWidth(1280);
    const sendCalls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/email-otp/send-verification-otp")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
        sendCalls.push(body.email ?? "");
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    const { unmount } = render(
      <App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />,
    );

    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "alice@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));

    const otpInput = (await screen.findByTestId("signin-otp-input")) as HTMLInputElement;
    // Clear OTP heading, flat recipient line (no nested email-bar box), single "6 位" mention, no 000000 placeholder,
    // custom server hidden when collapsed, and zero duplicate status box.
    const signInText = screen.getByTestId("signin-screen").textContent ?? "";
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("输入验证码");
    expect(screen.getByTestId("signin-screen").querySelector(".bosun-signin__email-bar")).toBeNull();
    expect(signInText.match(/6\s*位/g)).toHaveLength(1);
    expect(otpInput.placeholder).not.toContain("000000");
    expect(otpInput.placeholder).not.toContain("6 位");
    expect(otpInput.getAttribute("inputmode")).toBe("numeric");
    expect(otpInput.getAttribute("autocomplete")).toBe("one-time-code");
    expect(screen.getByTestId("signin-otp-email").textContent).toBe("alice@example.test");
    expect(screen.getByTestId("signin-change-email-btn")).toHaveClass("bosun-signin__change-btn");
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("signin-status")).toBeNull();

    // Resend button is immediately disabled with legible ~60s countdown.
    const resendBtn = screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(true);
    expect(resendBtn.textContent).toMatch(/^\d+\s*秒后重发$/);

    // Paste with spaces/non-digits & full-width digits sanitizes cleanly to 6 digits and enables Verify.
    const verifyBtn = screen.getByTestId("signin-verify-otp-btn") as HTMLButtonElement;
    expect(verifyBtn.disabled).toBe(true);
    fireEvent.paste(otpInput, { clipboardData: { getData: () => "验证码：１２３ 456" } });
    expect(otpInput.value).toBe("123456");
    expect(verifyBtn.disabled).toBe(false);

    // Storage must NEVER contain OTP digits!
    const persistedRaw = window.localStorage.getItem(PENDING_OTP_STORAGE_KEY) ?? "";
    expect(persistedRaw).toContain("alice@example.test");
    expect(persistedRaw).not.toContain("123456");

    // Simulate reload: OTP screen stays visible IMMEDIATELY with zero skeleton flash!
    unmount();
    const slowRestoreStore = new MemoryLocalStore();
    slowRestoreStore.getSetting = () => new Promise(() => {});
    render(<App authServices={{ authStore: slowRestoreStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);
    expect(screen.queryByTestId("auth-checking")).toBeNull();
    expect(screen.getByTestId("signin-otp-input")).toBeTruthy();
    expect(screen.getByTestId("signin-otp-email").textContent).toBe("alice@example.test");
    expect((screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement).disabled).toBe(true);

    // Changing email away & re-entering same email restores cooldown without a duplicate network send!
    fireEvent.click(screen.getByTestId("signin-change-email-btn"));
    expect(screen.getByTestId("signin-email-input")).toBeTruthy();
    expect(screen.getByTestId("signin-resume-otp-btn")).toBeTruthy();
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    expect(screen.getByTestId("signin-otp-input")).toBeTruthy();
    expect(sendCalls).toHaveLength(1);
  });

  it("keeps email step on 429 with reload-persisted retry cooldown (no fabricated OTP), allows changing email, and syncs OTP resend 429/503 across tabs", async () => {
    setViewportWidth(390);
    let sendAttempt = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/email-otp/send-verification-otp")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
        sendAttempt += 1;
        if (body.email === "rate@example.test" && sendAttempt === 1) {
          return new Response(JSON.stringify({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 42 }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "42" },
          });
        }
        if (body.email === "resend@example.test" && sendAttempt === 2) {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.email === "resend@example.test" && sendAttempt === 3) {
          return new Response(JSON.stringify({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 29 }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "29" },
          });
        }
        return new Response(JSON.stringify({ code: "EMAIL_DELIVERY_FAILED", message: "Email sign-in unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    const first = render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);

    // 1. Server 429 on email step MUST stay on email step (no fabricated pending OTP) with persisted retry deadline.
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "rate@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));

    await waitFor(() => expect(screen.getByTestId("signin-error")).toBeTruthy());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();
    expect(screen.getByTestId("signin-error").textContent).toContain("42");
    expect(window.localStorage.getItem(PENDING_OTP_STORAGE_KEY)).toBeNull();
    const cooldownRaw = window.localStorage.getItem(OTP_RETRY_COOLDOWN_STORAGE_KEY) ?? "";
    expect(cooldownRaw).toContain("rate@example.test");
    expect(cooldownRaw).not.toContain('"otp"');
    const sendBtn = screen.getByTestId("signin-send-otp-btn") as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    expect(sendBtn.textContent).toMatch(/^(41|42)\s*秒后重试$/);

    // 2. Refresh preserves the scoped retry countdown on email step without fabricating an OTP step.
    first.unmount();
    render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();
    expect((screen.getByTestId("signin-email-input") as HTMLInputElement).value).toBe("rate@example.test");
    const sendBtnAfterReload = screen.getByTestId("signin-send-otp-btn") as HTMLButtonElement;
    expect(sendBtnAfterReload.disabled).toBe(true);
    expect(sendBtnAfterReload.textContent).toMatch(/^(40|41|42)\s*秒后重试$/);

    // 3. Changing email unlocks send immediately; typing rate@example.test back still respects its deadline.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "resend@example.test" } });
    expect((screen.getByTestId("signin-send-otp-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "rate@example.test" } });
    expect((screen.getByTestId("signin-send-otp-btn") as HTMLButtonElement).disabled).toBe(true);

    // 4. Switch to resend@example.test, send real 200 OTP, then verify OTP-step resend 429, cross-tab unlock, and 503 retryability.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "resend@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());

    // Unlock initial 60s resend via cross-tab storage update, then trigger server 429 on resend.
    const expiredCooldownRec = createPendingOtpRecord({
      email: "resend@example.test",
      relayUrl: "https://relay.bosun.sh",
      cooldownSeconds: 0,
    });
    savePendingOtp(expiredCooldownRec);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PENDING_OTP_STORAGE_KEY,
          newValue: window.localStorage.getItem(PENDING_OTP_STORAGE_KEY),
        }),
      );
    });
    const resendBtn = screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(false);
    fireEvent.click(resendBtn);
    await waitFor(() => expect(screen.getByTestId("signin-error").textContent).toContain("29"));
    expect((screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement).textContent).toMatch(/^(28|29)\s*秒后重发$/);

    // Unlock again via cross-tab update, then verify 503 delivery error keeps resend immediately actionable!
    savePendingOtp(expiredCooldownRec);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PENDING_OTP_STORAGE_KEY,
          newValue: window.localStorage.getItem(PENDING_OTP_STORAGE_KEY),
        }),
      );
    });
    fireEvent.click(screen.getByTestId("signin-resend-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-error")).toBeTruthy());
    expect((screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement).disabled).toBe(false);
  });

  it("hides custom server URL completely when Advanced is collapsed on both Email and OTP steps and reveals it only when expanded", async () => {
    setViewportWidth(390);
    window.localStorage.setItem(
      "bosun.web.ui-prefs.v1",
      JSON.stringify({ relayUrl: "https://custom.relay.example.test" }),
    );
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/api/auth/email-otp/send-verification-otp")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    render(<App authServices={{ authStore, keyStore, fetchImpl }} />);

    // Email step: custom server URL must NOT appear anywhere while Advanced is collapsed.
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
    expect(screen.getByTestId("signin-screen").textContent).not.toContain("custom.relay.example.test");

    // Advance to OTP step: custom server URL must STILL remain completely hidden while collapsed.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "bob@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
    expect(screen.getByTestId("signin-screen").textContent).not.toContain("custom.relay.example.test");

    // Expanding Advanced reveals the custom server URL input and privacy note.
    fireEvent.click(screen.getByTestId("signin-advanced-toggle"));
    const relayInput = screen.getByTestId("relay-url-input") as HTMLInputElement;
    expect(relayInput.value).toBe("https://custom.relay.example.test");
    expect(screen.getByTestId("signin-advanced-privacy-note")).toBeTruthy();

    // Collapsing hides the custom server URL again.
    fireEvent.click(screen.getByTestId("signin-advanced-toggle"));
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
    expect(screen.getByTestId("signin-screen").textContent).not.toContain("custom.relay.example.test");
  });

  it("renders approved v4 workflow-left / form-right layout across email, OTP, existing-account and auth skeleton without mirroring or demo chrome", async () => {
    setViewportWidth(1280);
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/email-otp/send-verification-otp")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/auth/sign-in/email-otp")) {
        return new Response(JSON.stringify({ user: { email: "existing@example.test" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v0/accounts")) {
        return new Response(
          JSON.stringify({
            accountId: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            email: "existing@example.test",
            sponsorOnline: true,
            sponsorReachable: true,
            pairV1: true,
            vaults: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);

    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());

    // Desktop wide split grid: workflow visual on LEFT (grid-column: 1), flat login form on RIGHT (grid-column: 2).
    const main = screen.getByTestId("signin-main");
    expect(main.getAttribute("data-layout")).toBe("workflow-left");
    const visual = screen.getByTestId("signin-workflow-visual");
    const formPanel = screen.getByTestId("signin-form-panel");
    expect(main.contains(visual)).toBe(true);
    expect(main.contains(formPanel)).toBe(true);
    // Flat form: no nested surface-card wrapper.
    expect(formPanel.querySelector(".surface-card")).toBeNull();

    // Verify stylesheet locks workflow visual to column 1 (left) and form panel to column 2 (right),
    // and collapses to single-column login-first on mobile (<= 959px) without mirroring the SVG.
    const appCss = readFileSync(resolve(__dirname, "styles/app.css"), "utf8");
    expect(appCss).toMatch(/\.bosun-signin__main\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(312px,\s*372px\)/);
    expect(appCss).toMatch(/\.bosun-signin__visual\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*1;/);
    expect(appCss).toMatch(/\.bosun-signin__panel\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*1;/);
    expect(appCss).toMatch(/\.bosun-boot-skeleton__auth-main\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(312px,\s*372px\)/);
    expect(appCss).toMatch(/\.bosun-boot-skeleton__auth-visual\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*1;/);
    expect(appCss).toMatch(/\.bosun-boot-skeleton__auth-panel\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*1;/);
    expect(appCss).toMatch(/@media \(max-width:\s*959px\)[\s\S]*\.bosun-signin__visual,[\s\S]*display:\s*none;/);

    // SVG workflow: unmirrored, all 5 stages + 3 runtimes present, zero external URLs.
    const svg = screen.getByTestId("signin-workflow-svg");
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("viewBox")).toBe("0 0 784 520");
    expect(svg.getAttribute("transform")).toBeNull();
    expect(svg.textContent).toContain("拆分任务");
    expect(svg.textContent).toContain("实现接口");
    expect(svg.textContent).toContain("Claude Code");
    expect(svg.textContent).toContain("更新界面");
    expect(svg.textContent).toContain("Codex");
    expect(svg.textContent).toContain("补充测试");
    expect(svg.textContent).toContain("Antigravity");
    expect(svg.textContent).toContain("审查变更");
    expect(svg.textContent).toContain("合并");
    expect(svg.querySelectorAll("image")).toHaveLength(0);
    expect(svg.innerHTML).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
    expect(svg.innerHTML).not.toContain("lobe-icons");

    // Zero demo/preview footer, device simulator, or fake sample controls.
    const fullText = screen.getByTestId("signin-screen").textContent ?? "";
    expect(fullText).not.toContain("交互预览");
    expect(fullText).not.toContain("不会发送邮件");
    expect(fullText).not.toContain("重新体验");
    expect(screen.queryByLabelText(/手机预览|桌面预览/)).toBeNull();

    // Theme toggle switches real document theme cleanly.
    const themeBtn = screen.getByTestId("signin-theme-toggle");
    const initialTheme = document.documentElement.dataset.theme;
    fireEvent.click(themeBtn);
    expect(document.documentElement.dataset.theme).toBe(initialTheme === "dark" ? "light" : "dark");

    // Inline email validation rejects malformed email without sending network call.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "invalid-email" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    expect(screen.getByTestId("signin-error").textContent).toBe("请输入有效的邮箱地址");
    expect(fetchImpl).not.toHaveBeenCalled();

    // Valid email -> OTP step keeps workflow-left split layout intact.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "existing@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    expect(screen.getByTestId("signin-workflow-svg")).toBeTruthy();
    expect(screen.getByTestId("signin-main").getAttribute("data-layout")).toBe("workflow-left");

    // Verify OTP for existing account without local keys -> existing-account step keeps workflow-left split layout.
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-existing-account")).toBeTruthy());
    expect(screen.getByTestId("signin-workflow-svg")).toBeTruthy();
    expect(screen.getByTestId("signin-main").getAttribute("data-layout")).toBe("workflow-left");
  });

  it("supports workflow pause/resume, prefers-reduced-motion static state, and packaged desktop native-local return", () => {
    setViewportWidth(1280);
    const onReturn = vi.fn();
    const { unmount } = render(
      <PreferencesProvider>
        <SignInScreen onAuthenticated={() => {}} onReturnToNativeLocal={onReturn} />
      </PreferencesProvider>,
    );

    const svg = screen.getByTestId("signin-workflow-svg") as unknown as SVGSVGElement & {
      pauseAnimations?: ReturnType<typeof vi.fn>;
      unpauseAnimations?: ReturnType<typeof vi.fn>;
    };
    const pauseSpy = vi.fn();
    const unpauseSpy = vi.fn();
    svg.pauseAnimations = pauseSpy;
    svg.unpauseAnimations = unpauseSpy;

    const pauseBtn = screen.getByTestId("signin-workflow-pause");
    expect(pauseBtn.getAttribute("aria-pressed")).toBe("false");
    expect(svg.getAttribute("data-paused")).toBe("false");

    fireEvent.click(pauseBtn);
    expect(pauseBtn.getAttribute("aria-pressed")).toBe("true");
    expect(pauseBtn.getAttribute("aria-label")).toBe("继续动画");
    expect(svg.getAttribute("data-paused")).toBe("true");
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(pauseBtn);
    expect(pauseBtn.getAttribute("aria-pressed")).toBe("false");
    expect(pauseBtn.getAttribute("aria-label")).toBe("暂停动画");
    expect(svg.getAttribute("data-paused")).toBe("false");
    expect(unpauseSpy).toHaveBeenCalled();

    // Native desktop local return button remains actionable when provided.
    fireEvent.click(screen.getByTestId("return-native-local-btn"));
    expect(onReturn).toHaveBeenCalledTimes(1);
    unmount();

    // prefers-reduced-motion: reduce hides pause control and freezes workflow in static completed state.
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      render(
        <PreferencesProvider>
          <SignInScreen onAuthenticated={() => {}} />
        </PreferencesProvider>,
      );
      const reducedSvg = screen.getByTestId("signin-workflow-svg");
      expect(reducedSvg.getAttribute("data-reduced-motion")).toBe("true");
      expect(screen.queryByTestId("signin-workflow-pause")).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("retires consumed pending OTP on existing-account authorization, resumes via verified session on reload, and falls back to email when session expires", async () => {
    setViewportWidth(1280);
    // Pre-seed another identity's unverified pending OTP to verify retirement is scoped to this identity.
    savePendingOtp(
      createPendingOtpRecord({
        email: "other@example.test",
        relayUrl: "wss://relay.bosun.sh",
      }),
    );
    clearActivePendingOtp();

    let sessionValid = false;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/auth/email-otp/send-verification-otp")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/auth/sign-in/email-otp")) {
        sessionValid = true;
        return new Response(JSON.stringify({ user: { email: "existing@example.test" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v0/accounts")) {
        if (!sessionValid) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            accountId: "acc_bbbbbbbbbbbbbbbbbbbbbbbbbb",
            email: "existing@example.test",
            sponsorOnline: true,
            sponsorReachable: true,
            pairV1: true,
            vaults: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    const first = render(
      <App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />,
    );

    // 1. Send OTP and verify for existing encrypted account with no local keys -> enters existing-account authorization.
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "existing@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());

    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-existing-account")).toBeTruthy());

    // Consumed pending OTP for existing@example.test MUST be retired (other identity stays intact),
    // and storage MUST NEVER contain OTP digits, accountId, or credentials.
    const pendingRaw = window.localStorage.getItem(PENDING_OTP_STORAGE_KEY) ?? "";
    expect(pendingRaw).not.toContain("existing@example.test");
    expect(pendingRaw).toContain("other@example.test");
    expect(pendingRaw).not.toContain("654321");
    const sessionHintRaw = window.sessionStorage.getItem("bosun.web.pendingDeviceAuth.v1") ?? "";
    expect(sessionHintRaw).not.toContain("654321");
    expect(sessionHintRaw).not.toContain("acc_bbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(sessionHintRaw).not.toContain("existing@example.test");

    // 2. Refresh while verified server session is still active:
    //    NEVER restores consumed OTP entry, NEVER skips device authorization into workspace,
    //    safely resumes existing-account device authorization from live server verification.
    first.unmount();
    const second = render(
      <App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />,
    );
    await waitFor(() => expect(screen.getByTestId("signin-existing-account")).toBeTruthy());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();
    expect(screen.queryByTestId("bosun-app-shell")).toBeNull();
    expect(screen.getByTestId("signin-existing-account").closest("[data-testid='signin-screen']")?.textContent).toContain(
      "existing@example.test",
    );

    // 3. Refresh after server session expires (401 on /v0/accounts):
    //    NEVER restores consumed OTP entry; starts cleanly at email without offering a stale resume link.
    sessionValid = false;
    second.unmount();
    render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    await waitFor(() => expect(window.sessionStorage.getItem("bosun.web.pendingDeviceAuth.v1")).toBeNull());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();
    expect(screen.queryByTestId("signin-existing-account")).toBeNull();
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "existing@example.test" } });
    expect(screen.queryByTestId("signin-resume-otp-btn")).toBeNull();
  });

  it("retires OTP immediately when POST sign-in succeeds even if GET /v0/accounts fails, preserves unverified pending on invalid POST, and blocks cross-tab cookie switch on retry", async () => {
    setViewportWidth(1280);
    // Keep another identity's unverified pending OTP to confirm scoped retirement.
    savePendingOtp(
      createPendingOtpRecord({
        email: "untouched@example.test",
        relayUrl: "wss://relay.bosun.sh",
      }),
    );
    clearActivePendingOtp();

    type LookupMode = "503" | "other_existing" | "other_new" | "alice_existing";
    let lookupMode: LookupMode = "503";
    let sessionEmail = "bob@example.test";
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/email-otp/send-verification-otp")) {
        return Response.json({ success: true }, { status: 200 });
      }
      if (url.includes("/api/auth/sign-in/email-otp")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { otp?: string };
        if (body.otp === "111111") {
          return Response.json({ message: "验证码错误" }, { status: 400 });
        }
        return Response.json({ user: { email: "alice@example.test" } }, { status: 200 });
      }
      if (url.endsWith("/v0/accounts")) {
        if (lookupMode === "503") {
          return Response.json({ message: "upstream unavailable" }, { status: 503 });
        }
        if (lookupMode === "other_existing") {
          return Response.json(
            {
              accountId: "acc_cccccccccccccccccccccccccc",
              email: "bob@example.test",
              sponsorOnline: true,
              sponsorReachable: true,
              pairV1: true,
              vaults: [],
            },
            { status: 200 },
          );
        }
        if (lookupMode === "other_new") {
          return Response.json(
            {
              accountId: null,
              sponsorOnline: false,
              sponsorReachable: false,
              pairV1: true,
              vaults: [],
            },
            { status: 200 },
          );
        }
        return Response.json(
          {
            accountId: "acc_dddddddddddddddddddddddddd",
            email: "alice@example.test",
            sponsorOnline: true,
            sponsorReachable: true,
            pairV1: true,
            vaults: [],
          },
          { status: 200 },
        );
      }
      if (url.endsWith("/api/auth/get-session")) {
        return Response.json({ user: { email: sessionEmail } }, { status: 200 });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const authStore = new MemoryLocalStore();
    const keyStore = new MemoryDeviceKeyStore();
    const first = render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);

    // 1. Send OTP and submit invalid code (POST 400): stays on OTP step AND preserves pending OTP across reload.
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "alice@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());

    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "111111" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-error")).toBeTruthy());
    expect(screen.getByTestId("signin-otp-input")).toBeTruthy();
    expect(window.localStorage.getItem(PENDING_OTP_STORAGE_KEY)).toContain("alice@example.test");

    // 2. Submit valid OTP: POST 200 consumes code, then GET /v0/accounts fails with 503.
    //    Pending OTP for alice MUST be retired immediately while untouched@example.test remains intact.
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-retry-verified-btn")).toBeTruthy());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();
    const pendingAfterPost = window.localStorage.getItem(PENDING_OTP_STORAGE_KEY) ?? "";
    expect(pendingAfterPost).not.toContain("alice@example.test");
    expect(pendingAfterPost).toContain("untouched@example.test");

    // 3. Cross-tab cookie hijack guard (existing account): if cookie now belongs to bob@example.test,
    //    retrying MUST fail closed and clear the retry button rather than switching accounts!
    lookupMode = "other_existing";
    fireEvent.click(screen.getByTestId("signin-retry-verified-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("signin-error").textContent).toContain("已切换至其他邮箱"),
    );
    expect(screen.queryByTestId("signin-retry-verified-btn")).toBeNull();
    expect(screen.queryByTestId("signin-existing-account")).toBeNull();
    expect(screen.queryByTestId("bosun-app-shell")).toBeNull();

    // 4. Reload after consumed POST never restores spent OTP step.
    first.unmount();
    const second = render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    expect(screen.queryByTestId("signin-otp-input")).toBeNull();

    // 5. Cross-tab cookie hijack guard when GET /v0/accounts returns accountId: null (brand-new account):
    //    handleRetryVerifiedSession checks GET /api/auth/get-session and rejects mismatched mailbox.
    lookupMode = "503";
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "alice@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-retry-verified-btn")).toBeTruthy());

    lookupMode = "other_new";
    sessionEmail = "bob@example.test";
    fireEvent.click(screen.getByTestId("signin-retry-verified-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("signin-error").textContent).toContain("已切换至其他邮箱"),
    );
    expect(screen.queryByTestId("signin-retry-verified-btn")).toBeNull();

    // 6. Matching verified cookie retry recovers cleanly into existing-account without needing another OTP.
    second.unmount();
    lookupMode = "503";
    render(<App authServices={{ authStore, keyStore, fetchImpl, allowInsecureLoopback: true }} />);
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "alice@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-retry-verified-btn")).toBeTruthy());

    lookupMode = "alice_existing";
    fireEvent.click(screen.getByTestId("signin-retry-verified-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-existing-account")).toBeTruthy());
    expect(screen.getByTestId("signin-screen").textContent).toContain("alice@example.test");
  });
});
