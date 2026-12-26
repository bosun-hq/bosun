import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  clearActivePendingOtp,
  clearAllPendingOtp,
  createPendingOtpRecord,
  DesktopBridgeDataSource,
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
    expect(checking.getAttribute("data-layout")).toBe("poster-left");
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

  it("says within a few seconds that the server does not answer, and lets the person try again", async () => {
    vi.useFakeTimers();
    let sends = 0;
    let fail!: (error: Error) => void;
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      if (!String(input).includes("send-verification-otp")) return Promise.resolve(new Response("{}", { status: 404 }));
      sends += 1;
      return new Promise<Response>((_, reject) => { fail = reject; });
    });
    render(<PreferencesProvider><SignInScreen authServices={{ authStore: new MemoryLocalStore(), keyStore: new MemoryDeviceKeyStore(), fetchImpl: fetchImpl as never, allowInsecureLoopback: true }} onAuthenticated={() => {}} /></PreferencesProvider>);
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "dana@example.com" } });
    const send = screen.getByTestId("signin-send-otp-btn");
    fireEvent.click(send);
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(screen.queryByTestId("signin-slow")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1_500); });
    expect(screen.getByTestId("signin-slow")).toHaveTextContent("还没有回应");
    fireEvent.click(send);
    expect(sends).toBe(1);
    await act(async () => { fail(new DOMException("signal timed out", "TimeoutError")); });
    expect(screen.queryByTestId("signin-slow")).toBeNull();
    expect(screen.getByTestId("signin-error")).toHaveTextContent("验证码发送失败");
    expect(send).toBeEnabled();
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
    expect(screen.getByTestId("signin-change-email-btn")).toHaveClass("bosun-signin__link-btn");
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("signin-status")).toBeNull();

    // Resend button is immediately disabled with legible ~60s countdown.
    const resendBtn = screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(true);
    expect(resendBtn.textContent).toMatch(/^\d+\s*秒后可重新发送$/);

    // Paste with spaces/non-digits & full-width digits sanitizes cleanly to 6 digits, which submit by themselves.
    const verifyBtn = screen.getByTestId("signin-verify-otp-btn") as HTMLButtonElement;
    expect(verifyBtn.disabled).toBe(true);
    fireEvent.paste(otpInput, { clipboardData: { getData: () => "验证码：１２３ 456" } });
    expect(otpInput.value).toBe("123456");
    expect(verifyBtn).toHaveAttribute("aria-busy", "true");
    await waitFor(() => expect(verifyBtn.disabled).toBe(false));
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/sign-in/email-otp"))).toHaveLength(1);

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
    expect((screen.getByTestId("signin-resend-otp-btn") as HTMLButtonElement).textContent).toMatch(/^(28|29)\s*秒后可重新发送$/);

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

  it("names the server host in the footer on both Email and OTP steps and reveals the editable URL only when expanded", async () => {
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

    // Email step: the footer says which server this sign-in goes to; the editable URL stays collapsed.
    await waitFor(() => expect(screen.getByTestId("signin-email-input")).toBeTruthy());
    const serverLine = () => screen.getByTestId("signin-advanced-toggle").parentElement?.textContent ?? "";
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
    expect(serverLine()).toContain("custom.relay.example.test");
    expect(serverLine()).not.toContain("https://");

    // Advance to OTP step: same footer, editable URL still collapsed.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "bob@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    expect(screen.queryByTestId("signin-custom-server-badge")).toBeNull();
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
    expect(serverLine()).toContain("custom.relay.example.test");

    // Expanding Advanced reveals the custom server URL input and privacy note.
    fireEvent.click(screen.getByTestId("signin-advanced-toggle"));
    const relayInput = screen.getByTestId("relay-url-input") as HTMLInputElement;
    expect(relayInput.value).toBe("https://custom.relay.example.test");
    expect(screen.getByTestId("signin-advanced-privacy-note")).toBeTruthy();

    // Collapsing hides the editable URL again.
    fireEvent.click(screen.getByTestId("signin-advanced-toggle"));
    expect(screen.queryByTestId("relay-url-input")).toBeNull();
  });

  it("renders the poster-left / form-right layout across email, OTP, existing-account and auth skeleton without demo chrome", async () => {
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

    // Desktop split: poster on the LEFT, form pane on the RIGHT, both inside one shell.
    const main = screen.getByTestId("signin-main");
    expect(main.getAttribute("data-layout")).toBe("poster-left");
    const visual = screen.getByTestId("signin-workflow-visual");
    const formPanel = screen.getByTestId("signin-form-panel");
    expect(main.contains(visual)).toBe(true);
    expect(main.contains(formPanel)).toBe(true);
    expect(visual.compareDocumentPosition(formPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(formPanel.querySelector(".surface-card")).toBeNull();

    // The stylesheet puts the poster in the first grid track and stacks it above the form on narrow
    // windows; the session-check skeleton reuses the same shell so the two cannot drift apart.
    const appCss = readFileSync(resolve(__dirname, "styles/app.css"), "utf8");
    expect(appCss).toMatch(/\.bosun-signin__shell\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*clamp\(420px,\s*46vw,\s*680px\)\)\s+minmax\(0,\s*1fr\)/);
    expect(appCss).toMatch(/@media \(max-width:\s*899px\)[\s\S]*\.bosun-signin__shell\s*\{[^}]*flex-direction:\s*column;/);
    expect(appCss).not.toContain("bosun-boot-skeleton__auth-main");

    // Poster: one unmirrored inline SVG, the three runtimes named beside it, zero external URLs.
    const svg = screen.getByTestId("signin-workflow-svg");
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("viewBox")).toBe("0 0 260 400");
    expect(svg.getAttribute("transform")).toBeNull();
    for (const word of ["拆分任务", "实现接口", "Claude Code", "更新界面", "Codex", "补充测试", "Antigravity"]) {
      expect(visual.textContent).toContain(word);
    }
    expect(svg.querySelectorAll("image")).toHaveLength(0);
    expect(svg.innerHTML).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);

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
    expect(fetchImpl.mock.calls.some(call => String(call[0]).includes("/api/auth/"))).toBe(false);

    // Valid email -> OTP step keeps the poster-left split layout intact.
    fireEvent.change(screen.getByTestId("signin-email-input"), { target: { value: "existing@example.test" } });
    fireEvent.click(screen.getByTestId("signin-send-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-otp-input")).toBeTruthy());
    expect(screen.getByTestId("signin-workflow-svg")).toBeTruthy();
    expect(screen.getByTestId("signin-main").getAttribute("data-layout")).toBe("poster-left");

    // Verify OTP for existing account without local keys -> existing-account step keeps the same layout.
    fireEvent.change(screen.getByTestId("signin-otp-input"), { target: { value: "654321" } });
    fireEvent.click(screen.getByTestId("signin-verify-otp-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-existing-account")).toBeTruthy());
    expect(screen.getByTestId("signin-workflow-svg")).toBeTruthy();
    expect(screen.getByTestId("signin-main").getAttribute("data-layout")).toBe("poster-left");
  });

  it("supports workflow pause/resume, prefers-reduced-motion static state, and packaged desktop native-local return", () => {
    setViewportWidth(1280);
    const onReturn = vi.fn();
    const offlineServices = { fetchImpl: async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }) };
    const { unmount } = render(
      <PreferencesProvider>
        <SignInScreen onAuthenticated={() => {}} onReturnToNativeLocal={onReturn} authServices={offlineServices} />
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
          <SignInScreen onAuthenticated={() => {}} authServices={offlineServices} />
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

  it("offers GitHub / Google only when the server enables them and leaves for the provider in this tab", async () => {
    setViewportWidth(1280);
    const starts: Record<string, string>[] = [];
    let startAnswer: () => Response = () => new Response(JSON.stringify({ url: "https://github.example/authorize" }), { status: 200 });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v0/auth/providers")) {
        return new Response(JSON.stringify({ email: true, github: true, google: false, passkey: true }), { status: 200 });
      }
      if (url.endsWith("/api/auth/sign-in/social")) {
        starts.push(JSON.parse(String(init?.body)));
        return startAnswer();
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });
    const navigate = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      render(
        <PreferencesProvider>
          <SignInScreen onAuthenticated={() => {}} authServices={{ fetchImpl, navigate, allowInsecureLoopback: true }} />
        </PreferencesProvider>,
      );
      // Only the provider the server reported shows up; the other never renders as a dead button.
      const githubBtn = await screen.findByTestId("signin-oauth-github-btn");
      expect(screen.queryByTestId("signin-oauth-google-btn")).toBeNull();

      // A refused start stays here and can be tried again.
      startAnswer = () => new Response(JSON.stringify({ error: "unavailable" }), { status: 404 });
      fireEvent.click(githubBtn);
      await waitFor(() => expect(screen.getByTestId("signin-error").textContent).toContain("没有启用 GitHub 登录"));
      expect(navigate).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem("bosun:oauth-return")).toBeNull();

      // A server that names something other than a web page is never followed.
      startAnswer = () => new Response(JSON.stringify({ url: "javascript:alert(1)" }), { status: 200 });
      fireEvent.click(githubBtn);
      await waitFor(() => expect(screen.getByTestId("signin-error").textContent).toContain("GitHub 授权没有完成"));
      expect(navigate).not.toHaveBeenCalled();

      startAnswer = () => new Response(JSON.stringify({ url: "https://github.example/authorize" }), { status: 200 });
      fireEvent.click(githubBtn);
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://github.example/authorize"));
      const home = window.location.origin + window.location.pathname;
      const marker = JSON.parse(window.sessionStorage.getItem("bosun:oauth-return")!) as { provider: string; attempt: string };
      expect(marker.attempt).toMatch(/^[0-9a-f]{32}$/);
      expect(starts.at(-1)).toEqual({
        provider: "github", callbackURL: `${home}?signin=${marker.attempt}`, errorCallbackURL: `${home}?signin=failed`, disableRedirect: true,
      });
      expect(openSpy).not.toHaveBeenCalled();
      expect(marker.provider).toBe("github");
    } finally {
      openSpy.mockRestore();
      window.sessionStorage.clear();
    }
  });

  it("continues on its own when the provider sends the tab back, and says so when it was refused", async () => {
    setViewportWidth(1280);
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(new URL(url).pathname);
      if (url.endsWith("/api/auth/get-session")) {
        return new Response(JSON.stringify({ user: { email: "back@example.test" } }), { status: 200 });
      }
      // A signed-in person without an account yet.
      if (url.endsWith("/v0/accounts")) return new Response("null", { status: 200 });
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });
    const back = (query: string) => {
      window.history.replaceState(null, "", `/${query}`);
      window.sessionStorage.setItem("bosun:oauth-return", JSON.stringify({ provider: "github", relayUrl: "ws://127.0.0.1:8787/ws", attempt: "a1" }));
      return render(
        <PreferencesProvider>
          <SignInScreen onAuthenticated={() => {}} authServices={{ fetchImpl, allowInsecureLoopback: true }} />
        </PreferencesProvider>,
      );
    };
    try {
      // The session is read without a click. Enrolling needs a socket, which this test has not got.
      const first = back("?signin=a1");
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("正在登录");
      expect(screen.queryByTestId("signin-email-input")).toBeNull();
      await waitFor(() => expect(screen.getByTestId("signin-error").textContent).toContain("GitHub 已验证，但完成登录失败"));
      expect(screen.getByTestId("signin-retry-verified-btn")).toBeTruthy();
      expect(window.sessionStorage.getItem("bosun:oauth-return")).toBeNull();
      first.unmount();

      // Back before authorizing: a session left in this browser by someone else is not picked up.
      asked.length = 0;
      const second = back("");
      expect(screen.getByTestId("signin-email-input")).toBeTruthy();
      expect(asked).not.toContain("/api/auth/get-session");
      expect(screen.queryByTestId("signin-error")).toBeNull();
      second.unmount();

      asked.length = 0;
      back("?signin=failed&error=access_denied");
      expect(screen.getByTestId("signin-error").textContent).toContain("GitHub 授权没有完成");
      expect(window.location.search).toBe("");
      expect(asked).not.toContain("/api/auth/get-session");
    } finally {
      window.sessionStorage.clear();
      window.history.replaceState(null, "", "/");
    }
  });

  it("signs in on the desktop bridge through the system browser and gets into an existing account without a second click", async () => {
    setViewportWidth(1280);
    const calls: string[] = [];
    let pollOutcome: Record<string, unknown> = { kind: "pending" };
    const onDesktopAuthenticated = vi.fn();
    let joined: { resolve: () => void; reject: (err: Error) => void } | undefined;
    const bridge = {
      relayUrl: "https://relay.bosun.sh",
      toasts: () => [],
      subscribe: () => () => {},
      authStateKind: () => "signed_out",
      accountSwitch: () => undefined,
      earlierSignInLocked: () => false,
      accountRefusal: () => undefined,
      desktopAuthProviders: async () => ({ email: true, github: true, google: true }),
      startDesktopOAuth: async (_url: string, provider: string) => {
        calls.push(`start:${provider}`);
        return { expiresAtMs: Date.now() + 180_000 };
      },
      pollDesktopOAuth: async () => {
        calls.push("poll");
        return pollOutcome;
      },
      reopenDesktopOAuth: async () => {
        calls.push("reopen");
      },
      cancelDesktopOAuth: async () => {
        calls.push("cancel");
      },
      checkDesktopSponsors: async () => ({ sponsorOnline: true, sponsorReachable: true, pairV1: true }),
      joinDesktopAccount: async () => {
        calls.push("join");
        return new Promise<void>((resolve, reject) => {
          joined = { resolve, reject };
        });
      },
      cancelDesktopPairing: async () => {
        calls.push("pair-cancel");
      },
    };
    const renderScreen = () =>
      render(
        <PreferencesProvider>
          <SignInScreen
            onAuthenticated={() => {}}
            onDesktopAuthenticated={onDesktopAuthenticated}
            desktopBridge={bridge as never}
          />
        </PreferencesProvider>,
      );

    // 1. Google -> pending -> reopen -> signed in.
    const first = renderScreen();
    fireEvent.click(await screen.findByTestId("signin-oauth-google-btn"));
    await waitFor(() => expect(screen.getByTestId("signin-oauth-wait")).toBeTruthy());
    expect(calls).toContain("start:google");
    await waitFor(() => expect(calls).toContain("poll"));
    fireEvent.click(screen.getByTestId("signin-oauth-reopen-btn"));
    await waitFor(() => expect(calls).toContain("reopen"));
    pollOutcome = { kind: "signedIn", accountId: "acc_1", email: "user@example.test" };
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(onDesktopAuthenticated).toHaveBeenCalledTimes(1));
    first.unmount();

    // 2. GitHub on an account that already has devices: the keys come by themselves. There is no
    //    recovery-key or passphrase entry, and a failure offers the next try right away.
    calls.length = 0;
    pollOutcome = {
      kind: "enrollmentRequired",
      accountId: "acc_2",
      email: "user@example.test",
      sponsorOnline: true,
      sponsorReachable: true,
      pairV1: true,
    };
    renderScreen();
    fireEvent.click(await screen.findByTestId("signin-oauth-github-btn"));
    await waitFor(() => expect(calls).toEqual(expect.arrayContaining(["join"])));
    const existing = screen.getByTestId("signin-existing-account");
    expect(existing.textContent).not.toMatch(/恢复口令|恢复密钥|批准|授权/);
    expect(existing.querySelector("input")).toBeNull();
    joined!.reject(new Error("closed"));
    fireEvent.click(await screen.findByTestId("signin-handover-retry-btn"));
    await waitFor(() => expect(calls.filter(call => call === "join")).toHaveLength(2));
    onDesktopAuthenticated.mockClear();
    joined!.resolve();
    await waitFor(() => expect(onDesktopAuthenticated).toHaveBeenCalledTimes(1));
  });
});

it("leaves the workspace as soon as the desktop app signs out, so no list is called unreadable meanwhile", async () => {
  vi.stubGlobal("innerWidth", 1280);
  const source = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:41011", token: "t", client: "bosun-desktop" }, {
    state: {
      connectionState: { kind: "connected" }, authState: { kind: "signed_in", account_id: "acc_me", device_id: "dev_me", email: "me@example.test" },
      machines: [], projects: [], threads: [], attention: [], subtasks: [],
      usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
    },
    devices: [], threadDetails: {},
  } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1], {
    fetchImpl: async () => Response.json({ ok: true, outcome: {} }),
  });
  let done = () => {};
  vi.spyOn(source, "signOutDesktop").mockReturnValue(new Promise<void>(resolve => { done = resolve; }));
  render(<App initialSource={source} />);
  fireEvent.click(await screen.findByTestId("sidebar-settings-btn"));
  fireEvent.click(screen.getByTestId("settings-nav:account"));
  fireEvent.click(screen.getByTestId("switch-signin-btn"));
  fireEvent.click(screen.getByTestId("settings-signout-confirm"));
  expect(await screen.findByText("正在退出登录…")).toBeInTheDocument();
  expect(screen.queryByTestId("sidebar-settings-btn")).toBeNull();
  await act(async () => done());
  expect(await screen.findByText(/^已退出登录。/)).toBeInTheDocument();
  vi.unstubAllGlobals();
});
