import React, { useEffect, useState, type ReactNode } from "react";
import { isMacDesktopBridge } from "./DesktopChrome.tsx";
import { Spinner } from "./kit.tsx";
import { SkeletonRow, ThreadSkeletonBody } from "./Loading.tsx";
import { readReducedMotionPreference } from "../screens/SignInScreen.tsx";
import { SignInPoster, useOneEntrance } from "./SignInPoster.tsx";

const ROWS = [["68%", "44%"], ["82%", "36%"], ["56%", "48%"], ["74%", "40%"], ["62%", "32%"], ["78%", "46%"]] as const;

/** The sign-in page before it can be used: all that is the same for everyone, with the field and the server still to come. */
function SignInFrame({ children }: { children: ReactNode }) {
  const ref = useOneEntrance();
  return (
    <div ref={ref} className="bosun-signin bosun-boot-skeleton--auth" data-testid="auth-checking" data-layout="poster-left" aria-busy="true">
      <div className="bosun-signin__shell">
        <SignInPoster testId="auth-checking-workflow" reducedMotion={readReducedMotionPreference()} paused={false} />
        <div className="bosun-signin__pane">
          <header className="bosun-signin__header" />
          <main className="bosun-signin__main">
            <section className="bosun-signin__col">
              <div className="bosun-signin__heading-group">
                <h1 className="bosun-signin__title">登录 Bosun</h1>
                <p className="bosun-signin__subtitle">登录后，会话和审批会同步到你的其他设备。</p>
              </div>
              <div className="bosun-signin__methods">
                <div className="bosun-signin__form" aria-hidden="true">
                  <span className="bosun-signin__label">邮箱</span>
                  <div className="bosun-signin__email-box boot-field"><i /><i /></div>
                </div>
                <p className="bosun-signin__note">第一次登录会自动创建账号，无需密码。</p>
                {children}
              </div>
            </section>
          </main>
          <footer className="bosun-signin__footer" aria-hidden="true">
            <div className="bosun-signin__server-line boot-server"><i /></div>
          </footer>
        </div>
      </div>
      <span className="sr-only" role="status">正在检查登录状态</span>
    </div>
  );
}

/**
 * What the app shows until the kept session is checked: the frame of the page that follows, in the page's own
 * classes, so that nothing moves when it takes this place. It shows nothing of the account.
 * A fast check never shows it (200 ms). After 2.5 s it says what it waits for, and after 6.5 s it offers a way out.
 */
export function SessionCheckSkeleton({
  variant,
  desktop,
  sidebarOpen = true,
  onRetry,
  onOpenSignIn,
}: {
  variant: "workspace" | "auth";
  desktop: boolean;
  sidebarOpen?: boolean;
  onRetry?: () => void;
  onOpenSignIn?: () => void;
}) {
  const [slowPhase, setSlowPhase] = useState<"initial" | "slow" | "stalled">("initial");

  useEffect(() => {
    const slowTimer = window.setTimeout(() => setSlowPhase("slow"), 2_500);
    const stalledTimer = window.setTimeout(() => setSlowPhase("stalled"), 6_500);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(stalledTimer);
    };
  }, []);

  const slow = (words: { waiting: string; stalled: string; signIn: string; className?: string }) => slowPhase !== "initial" && (
    <div className={`bosun-boot-skeleton__slow ${words.className ?? ""}`} role="status" data-testid="auth-checking-slow">
      <span>{slowPhase === "stalled" ? words.stalled : <><Spinner size={14} />{words.waiting}</>}</span>
      {slowPhase === "stalled" && (onRetry || onOpenSignIn) && (
        <div className="bosun-boot-skeleton__slow-actions">
          {onRetry && <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>重试</button>}
          {onOpenSignIn && <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenSignIn}>{words.signIn}</button>}
        </div>
      )}
    </div>
  );

  if (variant === "auth") {
    return (
      <SignInFrame>
        {slow({ waiting: "正在恢复会话…", stalled: "会话验证耗时较长，可重试或直接登录", signIn: "前往登录", className: "bosun-boot-skeleton__slow--left" })}
      </SignInFrame>
    );
  }

  const note = slow({ waiting: "正在恢复会话…", stalled: "会话恢复较慢，可重试或重新登录", signIn: "重新登录" });
  const checking = <span className="sr-only" role="status">正在检查登录状态</span>;

  if (!desktop) {
    return (
      <div className="bosun-boot-skeleton bosun-boot-skeleton--mobile app-shell app-shell--has-dock" data-testid="auth-checking" aria-busy="true">
        <div className="bosun-home">
          <header className="bosun-home__header" aria-hidden="true">
            <h1>对话</h1>
          </header>
          <div className="bosun-home__chips boot-chips" aria-hidden="true">{[64, 88, 112].map(width => <i key={width} style={{ width }} />)}</div>
          {note}
          <div className="boot-home-rows" aria-hidden="true">
            {ROWS.map(([title, detail]) => <SkeletonRow key={title} title={title} detail={detail} mark={false} />)}
          </div>
        </div>
        <div className="mobile-dock-wrap" aria-hidden="true">
          <div className="mobile-dock boot-dock">{[0, 1, 2, 3].map(i => <div key={i} className="mobile-dock__item"><i /><i /></div>)}</div>
        </div>
        {checking}
      </div>
    );
  }

  return (
    <div className="bosun-boot-skeleton bosun-boot-skeleton--desktop bosun-desktop-app" data-testid="auth-checking" aria-busy="true">
      {sidebarOpen && (
        <aside className="bosun-sidebar" aria-hidden="true">
          <div className="bosun-sidebar-header" style={{ paddingLeft: isMacDesktopBridge() ? 80 : 8 }}>
            <i className="boot-icon" />
            <span className="bosun-sidebar-header__brand">Bosun</span>
          </div>
          <div className="bosun-sidebar-actions boot-actions"><i /><i /><i /></div>
          <div className="boot-sidebar-rows">
            {ROWS.map(([title, detail]) => <SkeletonRow key={title} title={title} detail={detail} />)}
          </div>
        </aside>
      )}
      <div className="bosun-desktop-main">
        <div className="bosun-topbar" aria-hidden="true"><i className="boot-title" /></div>
        <div className="bosun-desktop-workspace-row">
          <div className="bosun-workspace-card">
            {note}
            <div className="thread-skeleton" aria-hidden="true"><ThreadSkeletonBody desktop /></div>
          </div>
        </div>
        <div className="bosun-statusbar" aria-hidden="true" />
      </div>
      {checking}
    </div>
  );
}
