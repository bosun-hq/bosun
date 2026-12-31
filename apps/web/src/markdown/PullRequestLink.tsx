import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GitMerge, GitPullRequest } from "lucide-react";
import type { PullRequestState, WorkTaskPullRequest } from "@bosun/client-core";
import { isPlainPress } from "../components/pr-panel/GitHubAnchor.tsx";
import { MessageLinksContext, type PullRequestPreview } from "./context.ts";
import "../styles/pr-link.css";

const HOVER_MS = 700;
const GAP = 4;
const EDGE = 8;

const STATE = { open: ["打开", "info"], merged: ["已合并", "success"], closed: ["已关闭", "muted"] } as const;
const CHECKS: Partial<Record<PullRequestState, readonly [string, string]>> = {
  checks_running: ["检查中", "warning"],
  checks_passed: ["检查通过", "success"],
  checks_failed: ["检查失败", "danger"],
};

const Badge = ({ tone, children }: { tone: string; children: ReactNode }) => <span className={`badge badge--${tone}`}>{children}</span>;

function Known({ pr, offline }: { pr: WorkTaskPullRequest; offline: boolean }) {
  const { record } = pr;
  if (!record) return <p className="pr-link-card__none">此线程没有该 PR 的快照</p>;
  const [state, tone] = STATE[record.state];
  // A pull request that is no longer open keeps its last checks, but not whether they passed.
  const skipped = record.checksPassed && record.checks?.passed === 0;
  const checks = record.checks && (skipped ? ["检查已跳过", "muted"] as const : CHECKS[pr.state!] ?? (record.checksPassed ? CHECKS.checks_passed : undefined));
  return (
    <>
      {pr.title && <p className="pr-link-card__title">{pr.title}</p>}
      <div className="pr-link-card__badges">
        <Badge tone={tone}>{state}</Badge>
        {checks ? <Badge tone={checks[1]}>{`${checks[0]} ${record.checks!.passed}/${record.checks!.total}`}</Badge> : !record.checks && <Badge tone="muted">暂无检查</Badge>}
        <Badge tone="muted">{offline ? "离线快照" : record.syncFailed ? "同步失败 · 已存快照" : "来自线程机器的快照"}</Badge>
      </div>
    </>
  );
}

/** The address of a pull request in a message. The pointer or the focus on it shows what the thread knows of it, and on the phone a tap does. */
export function PullRequestLink({ url, children }: { url: string; children?: ReactNode }) {
  const { openGitHub, pullRequest, phone = false } = useContext(MessageLinksContext);
  const link = useRef<HTMLAnchorElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  const [shown, setShown] = useState<PullRequestPreview>();
  const [place, setPlace] = useState<{ left: number; top: number }>();

  const hide = () => { clearTimeout(timer.current); setShown(undefined); setPlace(undefined); };
  const show = () => { clearTimeout(timer.current); setShown(pullRequest?.(url)); };
  const later = () => { clearTimeout(timer.current); timer.current = setTimeout(show, HOVER_MS); };
  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!shown) return;
    const box = link.current!.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = card.current!;
    const below = box.bottom + GAP;
    setPlace({
      left: Math.max(EDGE, Math.min(box.left, window.innerWidth - width - EDGE)),
      top: below + height + EDGE <= window.innerHeight ? below : Math.max(EDGE, box.top - GAP - height),
    });
    const outside = (event: Event) => { if (!link.current?.contains(event.target as Node) && !card.current?.contains(event.target as Node)) hide(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      hide();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", escape, true);
    };
  }, [shown]);

  /** Opens it in the app where that can be done, else the browser follows the address. */
  const open = (event: MouseEvent) => {
    hide();
    if (isPlainPress(event) && openGitHub?.(url)) event.preventDefault();
  };
  const press = (event: MouseEvent) => {
    // The keyboard and the menu of the message have no pointer, count as 0, and open it at once.
    if (!phone || event.detail === 0 || !isPlainPress(event)) return open(event);
    event.preventDefault();
    if (shown) hide(); else show();
  };

  const about = pullRequest?.(url);
  const state = about?.known?.state;
  const Mark = state === "merged" ? GitMerge : GitPullRequest;

  return (
    <>
      <a
        ref={link}
        className="md-link md-link--pr"
        data-href={url}
        data-testid="pr-link"
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={press}
        onContextMenu={hide}
        {...(phone ? { "aria-expanded": shown !== undefined } : {
          onPointerEnter: later, onPointerLeave: hide, onFocus: event => { if (event.currentTarget.matches(":focus-visible")) show(); }, onBlur: hide,
          ...(shown ? { "aria-describedby": id } : {}),
        })}
      ><Mark className={`md-link__pr${state ? ` bosun-pr-row__icon--${state}` : ""}`} size={14} strokeWidth={2} aria-hidden="true" />{about?.here && children === url ? `PR ${about.number}` : children}</a>
      {shown && createPortal(
        <div ref={card} id={id} role={phone ? "dialog" : "tooltip"} aria-label={phone ? `${shown.repo} #${shown.number}` : undefined} className="pr-link-card" data-testid="pr-link-preview" style={place ?? { visibility: "hidden" }}>
          <p className="pr-link-card__repo">{`${shown.repo} #${shown.number}`}</p>
          {shown.known ? <Known pr={shown.known} offline={shown.offline} /> : <p className="pr-link-card__none">此线程没有该 PR 的快照</p>}
          {phone && <a className="btn btn--secondary pr-link-card__open" data-testid="pr-link-preview-open" href={url} target="_blank" rel="noopener noreferrer" onClick={open}>{shown.here ? "查看 PR" : "在 GitHub 中打开"}</a>}
        </div>,
        document.body,
      )}
    </>
  );
}
