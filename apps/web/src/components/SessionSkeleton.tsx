import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { BosunMark } from "./Primitives.tsx";

/**
 * Calm layout-matched skeleton shell shown while validating an existing session at boot.
 * - Delayed appearance (`200ms` via CSS animation-delay) avoids any flash on fast checks.
 * - Uses Bosun warm-neutral semantic tokens (`--fill`, `--surface`, `--border-light`) with
 *   subtle shimmer, matching the real desktop/mobile workspace or sign-in geometry without
 *   ever exposing unauthorized workspace content.
 * - Surfaces a quiet progress note if validation is slow (`> 2.5s`) and recovery actions if
 *   very slow (`> 6s`).
 */
export function SessionCheckSkeleton({
  variant,
  desktop,
  onRetry,
  onOpenSignIn,
}: {
  variant: "workspace" | "auth";
  desktop: boolean;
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

  if (variant === "auth") {
    return (
      <div
        className="bosun-boot-skeleton bosun-boot-skeleton--auth"
        data-testid="auth-checking"
        data-layout="workflow-left"
        aria-busy="true"
      >
        <div className="bosun-boot-skeleton__auth-shell">
          <header className="bosun-boot-skeleton__auth-header" aria-hidden="true">
            <div className="bosun-signin__wordmark">
              <BosunMark size={26} />
              <span>Bosun</span>
            </div>
            <div className="bosun-skeleton bosun-sk-avatar" />
          </header>

          <main className="bosun-boot-skeleton__auth-main">
            <div className="bosun-boot-skeleton__auth-panel">
              <div className="bosun-boot-skeleton__auth-col">
                <div className="bosun-boot-skeleton__auth-heading" aria-hidden="true">
                  <div className="bosun-skeleton bosun-sk-h6 bosun-sk-w32" />
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w80" />
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w48" />
                </div>
                <div className="bosun-boot-skeleton__auth-form" aria-hidden="true">
                  <div className="bosun-skeleton bosun-sk-h3 bosun-sk-w16" />
                  <div className="bosun-skeleton bosun-sk-h10 bosun-sk-wfull bosun-sk-field" />
                  <div className="bosun-skeleton bosun-sk-h10 bosun-sk-wfull bosun-sk-pill" />
                </div>
                {slowPhase !== "initial" && (
                  <div
                    className="bosun-boot-skeleton__slow bosun-boot-skeleton__slow--left"
                    role="status"
                    data-testid="auth-checking-slow"
                  >
                    <span>{slowPhase === "stalled" ? "会话验证耗时较长，可重试或直接登录" : "正在恢复会话…"}</span>
                    {slowPhase === "stalled" && (onRetry || onOpenSignIn) && (
                      <div className="bosun-boot-skeleton__slow-actions">
                        {onRetry && (
                          <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
                            <RefreshCw size={13} strokeWidth={1.8} />
                            <span>重试</span>
                          </button>
                        )}
                        {onOpenSignIn && (
                          <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenSignIn}>
                            前往登录
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <aside
              className="bosun-boot-skeleton__auth-visual"
              data-testid="auth-checking-workflow"
              aria-hidden="true"
            >
              <div className="bosun-boot-skeleton__wf-diagram">
                <div className="bosun-skeleton bosun-boot-skeleton__wf-node" />
                <div className="bosun-boot-skeleton__wf-cards">
                  <div className="bosun-skeleton bosun-boot-skeleton__wf-card" />
                  <div className="bosun-skeleton bosun-boot-skeleton__wf-card" />
                  <div className="bosun-skeleton bosun-boot-skeleton__wf-card" />
                </div>
                <div className="bosun-boot-skeleton__wf-tail">
                  <div className="bosun-skeleton bosun-boot-skeleton__wf-node" />
                  <div className="bosun-skeleton bosun-boot-skeleton__wf-node" />
                </div>
              </div>
            </aside>
          </main>

          <div className="bosun-boot-skeleton__auth-bottom" aria-hidden="true" />
        </div>
        <span className="sr-only" role="status">
          正在检查登录状态
        </span>
      </div>
    );
  }

  // Workspace-shaped skeleton (matches desktop 272px sidebar + topbar + canvas, or mobile header + list + dock)
  return (
    <div
      className={`bosun-boot-skeleton ${desktop ? "bosun-boot-skeleton--desktop" : "bosun-boot-skeleton--mobile"}`}
      data-testid="auth-checking"
      aria-busy="true"
    >
      {desktop ? (
        <>
          <aside className="bosun-boot-skeleton__sidebar" aria-hidden="true">
            <div className="bosun-boot-skeleton__sidebar-head">
              <BosunMark size={20} />
              <div className="bosun-skeleton bosun-sk-h4 bosun-sk-w24" />
            </div>
            <div className="bosun-boot-skeleton__sidebar-actions">
              <div className="bosun-skeleton bosun-sk-h8 bosun-sk-wfull bosun-sk-pill" />
            </div>
            <div className="bosun-boot-skeleton__sidebar-list">
              {[72, 58, 84, 64, 76, 52].map((pct, i) => (
                <div key={i} className="bosun-boot-skeleton__sidebar-row">
                  <div className="bosun-skeleton bosun-sk-dot" />
                  <div className="bosun-boot-skeleton__sidebar-lines">
                    <div className="bosun-skeleton bosun-sk-h35" style={{ width: `${pct}%` }} />
                    <div className="bosun-skeleton bosun-sk-h25" style={{ width: `${Math.max(36, pct - 24)}%` }} />
                  </div>
                </div>
              ))}
            </div>
            <div className="bosun-boot-skeleton__sidebar-foot">
              <div className="bosun-skeleton bosun-sk-avatar" />
              <div className="bosun-skeleton bosun-sk-h3 bosun-sk-w40" />
            </div>
          </aside>
          <div className="bosun-boot-skeleton__main">
            <div className="bosun-boot-skeleton__topbar" aria-hidden="true">
              <div className="bosun-skeleton bosun-sk-h4 bosun-sk-w40" />
              <div className="bosun-boot-skeleton__topbar-right">
                <div className="bosun-skeleton bosun-sk-h7 bosun-sk-w24 bosun-sk-pill" />
                <div className="bosun-skeleton bosun-sk-h7 bosun-sk-w7 bosun-sk-pill" />
              </div>
            </div>
            <div className="bosun-boot-skeleton__canvas" aria-hidden="true">
              <div className="bosun-boot-skeleton__thread">
                <div className="bosun-skeleton bosun-sk-h5 bosun-sk-w48" />
                <div className="bosun-boot-skeleton__card">
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w80" />
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w60" />
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w40" />
                </div>
                <div className="bosun-boot-skeleton__card">
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w68" />
                  <div className="bosun-skeleton bosun-sk-h35 bosun-sk-w48" />
                </div>
              </div>
              <div className="bosun-boot-skeleton__composer">
                <div className="bosun-skeleton bosun-sk-h12 bosun-sk-wfull" />
              </div>
            </div>
            {slowPhase !== "initial" && (
              <div className="bosun-boot-skeleton__slow bosun-boot-skeleton__slow--bar" role="status" data-testid="auth-checking-slow">
                <span>{slowPhase === "stalled" ? "连接恢复较慢，可重试或重新登录" : "正在恢复加密会话…"}</span>
                {slowPhase === "stalled" && (onRetry || onOpenSignIn) && (
                  <div className="bosun-boot-skeleton__slow-actions">
                    {onRetry && (
                      <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
                        <RefreshCw size={13} strokeWidth={1.8} />
                        <span>重试</span>
                      </button>
                    )}
                    {onOpenSignIn && (
                      <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenSignIn}>
                        重新登录
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="bosun-boot-skeleton__mobile-shell">
          <div className="bosun-boot-skeleton__mobile-head" aria-hidden="true">
            <BosunMark size={22} />
            <div className="bosun-skeleton bosun-sk-h4 bosun-sk-w24" />
          </div>
          <div className="bosun-boot-skeleton__mobile-list" aria-hidden="true">
            {[78, 62, 86, 54, 70].map((pct, i) => (
              <div key={i} className="bosun-boot-skeleton__mobile-row">
                <div className="bosun-skeleton bosun-sk-h4" style={{ width: `${pct}%` }} />
                <div className="bosun-skeleton bosun-sk-h3" style={{ width: `${Math.max(38, pct - 24)}%` }} />
              </div>
            ))}
          </div>
          {slowPhase !== "initial" && (
            <div className="bosun-boot-skeleton__slow" role="status" data-testid="auth-checking-slow">
              <span>{slowPhase === "stalled" ? "会话恢复较慢，可重试或重新登录" : "正在恢复会话…"}</span>
              {slowPhase === "stalled" && (onRetry || onOpenSignIn) && (
                <div className="bosun-boot-skeleton__slow-actions">
                  {onRetry && (
                    <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
                      <RefreshCw size={13} strokeWidth={1.8} />
                      <span>重试</span>
                    </button>
                  )}
                  {onOpenSignIn && (
                    <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenSignIn}>
                      重新登录
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="bosun-boot-skeleton__mobile-dock" aria-hidden="true">
            {[0, 1, 2, 3].map(i => (
              <div key={i} className="bosun-skeleton bosun-sk-h7 bosun-sk-w16 bosun-sk-pill" />
            ))}
          </div>
        </div>
      )}
      <span className="sr-only" role="status">
        正在检查登录状态
      </span>
    </div>
  );
}
