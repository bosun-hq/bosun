import { useEffect, useState, type ReactNode } from "react";
import { github } from "@bosun/client-core";
import { externalLinkUrl } from "../../markdown/web-url.ts";
import { Icon } from "../Icon.tsx";
import { ActionButton, Button, CopyButton, Spinner } from "../kit.tsx";
import type { PrPanelContext } from "./usePrPanel.ts";

/** Text that depends on the time. Only this part is drawn again each second. */
export function Live({ read, className, testId }: { read: (now: number) => string | undefined | null; className?: string; testId?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className={className} data-testid={testId}>{read(Math.max(now, Date.now()))}</span>;
}

export const Ago = ({ at }: { at: number }) => <Live className="pr-note" read={now => `· ${github.ago(at, now)}`} />;

export const Avatar = ({ login }: { login: string }) => <span className="pr-avatar" aria-hidden="true">{(login[0] ?? "?").toUpperCase()}</span>;
export const GONE = "已删除的用户";

export function OutLink({ href, label, className = "pr-link", testId, children }: { href: string; label?: string; className?: string; testId?: string; children: ReactNode }) {
  const url = externalLinkUrl(href);
  return url ? <a className={className} href={url} target="_blank" rel="noopener noreferrer" aria-label={label} data-testid={testId}>{children}<Icon name="external" size={12} /></a> : <span className={className}>{children}</span>;
}

export const RetryButton = ({ onRetry, testId, label = "重试" }: { onRetry: () => unknown; testId?: string; label?: string }) => (
  <ActionButton className="pr-pill" data-testid={testId} onClick={onRetry}>{label}</ActionButton>
);

export function Banner({ tone, icon, testId, children, action }: { tone: "danger" | "warning"; icon: string; testId: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="pr-banner" data-tone={tone} data-testid={testId} role="status">
      <Icon name={icon} size={15} />
      <span className="pr-banner__text">{children}</span>
      {action}
    </div>
  );
}

const STATE_ICONS = { key: "key", offline: "wifi-off", pullRequest: "pull-request", alert: "alert", hexagonDot: "hexagon-dot" } as const;

/** Why there is nothing to show, in the middle of the panel. */
export function StateView({ read, testId, onRetry }: { read: (now: number) => github.StateCopy; testId: string; onRetry: () => unknown }) {
  const copy = read(Date.now());
  return (
    <div className="pr-state" data-testid={testId} data-tone={copy.tone}>
      <span className="pr-state__icon"><Icon name={STATE_ICONS[copy.icon]} size={20} /></span>
      <strong>{copy.title}</strong>
      {copy.description && <Live className="pr-state__text" read={now => read(now).description} />}
      {copy.command && (
        <div className="pr-state__command">
          <Icon name="terminal-prompt" size={14} />
          <span className="mono">在该机器上运行 {copy.command}</span>
          <CopyButton text={copy.command} testId="pr-copy-command" />
        </div>
      )}
      {copy.retry && <Button testId="pr-retry" label="重试" variant="primary" leading={<Icon name="refresh" size={14} />} onClick={onRetry} />}
    </div>
  );
}

const Bars = ({ widths }: { widths: readonly string[] }) => <>{widths.map((width, at) => <span key={at} className="pr-bar" style={{ width }} />)}</>;

export const Skeleton = () => (
  <div className="pr-skeleton" role="status" aria-label="正在读取" data-testid="pr-skeleton">
    <Bars widths={["180px", "70%", "46%", "100%", "92%", "78%", "100%", "60%"]} />
  </div>
);

export const Loading = ({ testId, widths = ["100%", "84%", "62%"] }: { testId: string; widths?: readonly string[] }) => (
  <div className="pr-skeleton pr-skeleton--rows" role="status" aria-label="正在读取" data-testid={testId}><Bars widths={widths} /></div>
);

/** What a section says while it has no rows, or after a read of it failed. */
export function SectionState({ ctx, section, testId, failed = "无法读取这部分" }: { ctx: PrPanelContext; section: github.GitHubSection; testId: string; failed?: string }) {
  const view = ctx.section(section);
  const note = github.sectionNote(view, { read: ctx.canRead, refreshing: ctx.refreshing });
  const { error } = view;
  return (
    <>
      {error && (
        <div className="pr-failed" role="alert" data-testid={`${testId}:error`}>
          <Live className="pr-note" read={now => (error.code === "rate_limited" ? github.sectionErrorText(error, now) : failed)} />
          <RetryButton testId={`${testId}:retry`} onRetry={() => ctx.retry(section)} />
        </div>
      )}
      {note === "uncached" && <p className="pr-note" data-testid={`${testId}:uncached`}>现在读不到，也没有缓存这部分</p>}
      {note === "loading" && <Loading testId={`${testId}:loading`} />}
    </>
  );
}

/** The next page of a section, and the note under a list that GitHub cut short. */
export function MoreRows({ ctx, section, label = "显示更多", truncated, testId }: { ctx: PrPanelContext; section: github.GitHubSection; label?: string; truncated: ReactNode; testId: string }) {
  const view = ctx.section(section);
  return (
    <>
      {view.more && <ActionButton className="pr-pill pr-pill--more" busy={view.loading} data-testid={`${testId}:more`} onClick={() => ctx.more(section)}>{label}</ActionButton>}
      {view.truncated && !view.more && truncated}
    </>
  );
}

export function Footer({ read, onRefresh }: { read: (now: number) => github.PanelFooter; onRefresh: () => unknown }) {
  const { tone, refresh } = read(Date.now());
  return (
    <div className="pr-foot" data-testid="pr-footer">
      {tone === "spin" ? <Spinner size={12} /> : <span className="pr-foot__dot" data-tone={tone} />}
      <Live className="truncate" testId="pr-footer-text" read={now => read(now).text} />
      {refresh && <ActionButton className="pr-foot__refresh" data-testid="pr-refresh" onClick={onRefresh}><Icon name="refresh" size={13} />刷新</ActionButton>}
    </div>
  );
}

/** A heading that folds what is under it. */
export function Fold({ title, open, onToggle, testId, trailing }: { title: string; open: boolean; onToggle: () => void; testId: string; trailing?: ReactNode }) {
  return (
    <button type="button" className="pr-heading" aria-expanded={open} data-testid={testId} onClick={onToggle}>
      {title}
      <Icon name={open ? "chevron-down" : "chevron-right"} size={13} />
      {trailing}
    </button>
  );
}
