import React, { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  formatClock,
  offeredScopes,
  PERMISSION_MODE_META,
  type ApprovalDecision,
  type ApprovalItem,
  type ApprovalScopeName,
  type ApprovalScopeSummary,
} from "@bosun/client-core";
import { DiffView } from "../DiffView.tsx";
import { Icon } from "../Icon.tsx";
import { Menu } from "../Menu.tsx";
import { Button, CopyButton, Modal } from "../kit.tsx";
import { Card, CardError, Choice, errorText, Kbd, useSettled } from "./Card.tsx";

/** What 本线程不再询问 changes, and whether it can be turned on from here. */
export interface FullAccess {
  /** Why it cannot. */
  blocked?: string;
  machine: string;
  folder: string;
  dirty?: boolean | undefined;
  /** Gives the thread full access. It rejects when the machine did not take that. */
  turnOn: () => Promise<void>;
}

const FOLD_LINES = 6;
const FOLD_CHARS = 480;
/** The machine confirms a decision in its record. A button that waits longer than this can be pressed again. */
const CONFIRM_MS = 20_000;

const SCOPES: Record<ApprovalScopeName, { decision: ApprovalDecision; title: string; note: string; place: string; receipt: string }> = {
  session: { decision: "approve_session", title: "本会话记住这条操作", note: "只对本会话里完全相同的操作生效，换一条命令仍会询问", place: "本会话", receipt: "（本会话）" },
  project: { decision: "approve_project", title: "本项目总是允许", note: "仅记住此项目内的这一个精确操作，可撤销", place: "此项目", receipt: "（始终 · 此项目）" },
  machine: { decision: "approve_machine", title: "本机总是允许", note: "仅记住这台机器上的这一个精确操作，可撤销", place: "这台机器", receipt: "（始终 · 这台机器）" },
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const counts = (item: ApprovalItem) => {
  const added = item.diffs?.reduce((sum, diff) => sum + diff.added, 0) ?? 0;
  const removed = item.diffs?.reduce((sum, diff) => sum + diff.removed, 0) ?? 0;
  return added || removed ? `+${added} −${removed}` : "";
};
/** Claude's own tools ask in words, such as "读取 README.md". */
const ownTool = (item: ApprovalItem) => item.tool?.server === "claude";
const toolName = (tool: NonNullable<ApprovalItem["tool"]>) => [tool.server, tool.name].filter(Boolean).join(" · ");

/** What a request asks for, in one line: "运行 git log", "编辑 math.ts +3 −1", "berth · list_logs". */
export function askedFor(item: ApprovalItem): string {
  if (item.type === "command") return item.command ? `运行 ${clip(oneLine(item.command), 60)}` : "执行命令";
  if (item.type === "network" && item.hosts?.length) return item.hosts.join("、");
  if (item.type === "tool" && item.tool && !ownTool(item)) return toolName(item.tool);
  return [clip(oneLine(item.command), 60), counts(item)].filter(Boolean).join(" ");
}

/** The action that a remembered approval covers, whole. */
const exactAction = (item: ApprovalItem) => {
  const what = item.type === "command" ? `运行 ${item.command}`
    : item.type === "network" && item.hosts?.length ? `访问 ${item.hosts.join("、")}`
    : item.type === "tool" && item.tool && !ownTool(item)
      ? `${toolName(item.tool)}${item.tool.args.length ? `（${item.tool.args.map(([key, value]) => `${key}：${value}`).join("，")}）` : ""}`
      : item.command;
  return item.cwd && item.cwd !== "." ? `${what}（目录：${item.cwd}）` : what;
};

/** A request that waits behind the one that is open. */
function QueuedApproval({ item, highlighted, onShow }: { item: ApprovalItem; highlighted?: boolean | undefined; onShow: () => void }) {
  return (
    <div id={`timeline-item-${item.id}`} className="ask-queued" role="group" aria-label={`等你批准：${askedFor(item)}`} data-testid={`approval-queued:${item.id}`} data-highlight={highlighted || undefined}>
      <Icon name="shield" size={14} />
      <span className="truncate">{askedFor(item)}</span>
      <Button testId={`approval-show:${item.id}`} label="显示" variant="tertiary" compact onClick={onShow} />
    </div>
  );
}

const TONES: Record<string, { tone: string; icon: string }> = {
  approved: { tone: "allowed", icon: "shield-check" },
  declined: { tone: "denied", icon: "shield-x" },
  cancelled: { tone: "cancelled", icon: "shield-minus" },
};

/** The remembered approvals that were taken back from here. Their records stay as they were. */
const revoked = new Set<string>();

/** A request that was decided: one line, with the exact action under it. */
function ApprovalReceipt({ item, highlighted, onRevoke }: Pick<ApprovalCardProps, "item" | "onRevoke"> & { highlighted?: boolean | undefined }) {
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen(!open);
  const [revoking, setRevoking] = useState(false);
  const [failed, setFailed] = useState(false);
  const { receipt } = item;
  // It appears where the decision was just made.
  const settled = useSettled(`${item.id}|${item.state}`);
  const revoke = async () => {
    setRevoking(true);
    setFailed(false);
    try {
      await onRevoke!(receipt!.rule!);
      revoked.add(receipt!.rule!);
    } catch {
      setFailed(true);
    }
    setRevoking(false);
  };
  const policy = receipt?.by === "策略";
  const verb = item.state === "approved" ? "批准" : "拒绝";
  const lead = item.state === "cancelled" ? "" : policy ? `策略${verb}了` : receipt ? `你${verb}了` : `已${verb}`;
  const scope = Object.values(SCOPES).find(entry => entry.decision === receipt?.decision);
  const trail = item.state === "cancelled" ? "的请求已取消" : item.state === "approved" ? scope?.receipt ?? "" : "";
  const { tone, icon } = TONES[item.state] ?? TONES.cancelled!;
  return (
    <div id={`timeline-item-${item.id}`} className="ask-receipt" data-testid={`approval-receipt:${item.id}`} data-tone={tone} data-highlight={highlighted || undefined}>
      <div className="ask-receipt__line">
        <button type="button" className="ask-receipt__what" aria-expanded={open} onClick={toggle}>
          <Icon name={icon} size={14} />
          <span className="ask-receipt__say">
            {lead}
            <span className="ask-receipt__chip"><span className="truncate">{askedFor(item)}</span></span>
            {trail}
          </span>
        </button>
        {receipt?.rule && onRevoke && (revoked.has(receipt.rule) ? <small data-testid={`revoked:${item.id}`}>已撤销</small>
          : <Button testId={`revoke:${item.id}`} label="撤销" busyLabel="正在撤销…" variant="tertiary" compact busy={revoking} disabled={!settled} onClick={revoke} />)}
        {failed && <small className="ask-receipt__failed" role="alert">没能撤销</small>}
        <button type="button" className="ask-receipt__when" tabIndex={-1} aria-hidden="true" onClick={toggle}>
          {receipt && <time>{formatClock(receipt.at)}</time>}
          <Icon name="chevron-right" size={14} className="ask-receipt__arrow" />
        </button>
      </div>
      {receipt?.feedback && <p className="ask-receipt__more">你的回复：{receipt.feedback}</p>}
      {open && (
        <div className="ask-receipt__more" data-testid={`approval-details:${item.id}`}>
          {receipt && <span className="ask__small" title={receipt.signaturePreview ? `签名 ${receipt.signaturePreview}` : undefined}>由{receipt.by}{verb}{receipt.rule && !trail ? " · 已记住这条规则" : ""}</span>}
          {item.reason && <span className="ask__small">{item.state === "cancelled" ? item.reason : `原因：${item.reason}`}</span>}
          <ApprovalBody item={item} whole />
        </div>
      )}
    </div>
  );
}

function scopeReason(reason: string): string {
  const [code, rest = ""] = [reason.split(":")[0]!, reason.slice(reason.indexOf(":") + 1)];
  switch (code) {
    case "cross_workspace_project": return `跨项目工作区：${rest}`;
    case "untrusted_remote_target": return `未受信远程机器：${rest}`;
    case "explicit_ask_policy": return `显式审批策略：${rest}`;
    case "profile_consent_required": return "Antigravity 可能不经询问就运行命令或修改文件";
    case "strict_caller_mode":
    case "caller_mode_requires_approval": return "父会话的权限是需确认";
    case "previously_declined_retry": return "曾被拒绝的重试需重新确认";
    default: return reason;
  }
}

function DispatchScope({ id, scope }: { id: string; scope: ApprovalScopeSummary }) {
  return (
    <div className="ask__box" data-testid={`approval-scope:${id}`}>
      <div className="ask__row">
        <strong className="ask__title">合并范围确认 · {scope.taskCount} 项任务</strong>
        <span className="ask__space" />
        <span className="ask__badge">调用方：{PERMISSION_MODE_META[scope.callerMode].shortLabel}</span>
      </div>
      <p>{scope.impact}</p>
      {scope.reasons.map(reason => <p key={reason} className="ask__warn">{scopeReason(reason)}</p>)}
      {scope.targets.map((target, index) => (
        <div key={index} className="ask__row">
          <Icon name="server" size={14} />
          <span className="ask__title">{target.machine}</span>
          <span className="ask__mono">{target.project} · {target.runtime}</span>
          <span className="ask__space" />
          <span className="ask__badge" data-tone={target.trustedAutoAccept ? "success" : "warning"}>
            {target.local ? (target.sameWorkspace === false ? "本机跨项目" : "本机工作区") : target.trustedAutoAccept ? "受信远程" : "未受信远程"}
          </span>
          <span className="ask__badge">
            {PERMISSION_MODE_META[target.mode].shortLabel}{target.cap ? ` / 上限 ${PERMISSION_MODE_META[target.cap].shortLabel}` : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

const listed = (files: string[]) => files.join("、");

/** What a command does, in a few lines above its text. */
function CommandEffects({ item }: { item: ApprovalItem }) {
  const { effects } = item;
  if (!effects) return null;
  const { why, reads, writes, deletes, more } = effects;
  const rows = ([["读取", reads], ["写入", writes], ["删除", deletes]] as const).filter(([, files]) => files.length > 0);
  if (!why && rows.length === 0) return null;
  return (
    <div className="ask-effects" data-testid={`command-effects:${item.id}`}>
      {why && <p className="ask-effects__why"><Icon name="shield" size={14} /><span>需要确认：{why}</span></p>}
      {rows.length > 0 && <dl>{rows.map(([what, files]) => <React.Fragment key={what}><dt>{what}</dt><dd>{listed(files)}</dd></React.Fragment>)}</dl>}
      {more && <p>还会运行其他程序，它们会改动哪些文件从命令里看不出来。</p>}
    </div>
  );
}

/** What is being approved. `whole` is for a request that was decided: only the exact action. */
function ApprovalBody({ item, place, shownCommand, whole = false }: { item: ApprovalItem; place?: string | undefined; shownCommand?: string; whole?: boolean }) {
  const { tool } = item;
  const reason = !whole && item.reason && <p>原因：{item.reason}</p>;
  return (
    <>
      {item.type === "command" ? (
        <>
          <div className="ask__row">
            {!whole && <span>想在{place ? ` ${place} ` : ""}执行</span>}
            <span className="ask__space" />
            {item.command && <CopyButton inline text={item.command} name="复制完整命令" testId={`copy-command:${item.id}`} />}
          </div>
          {!whole && <CommandEffects item={item} />}
          {item.command && (
            // It scrolls by itself, so that the buttons stay in reach. The keyboard has to get there too.
            <div className="ask__code ask__code--command" tabIndex={0} role="region" aria-label="完整命令" data-testid={`approval-command:${item.id}`}>{shownCommand ?? item.command}</div>
          )}
        </>
      ) : item.type === "tool" && tool && !ownTool(item) ? (
        <div className="ask__lead">
          {tool.server && <span className="ask__letter" aria-hidden="true">{tool.server.slice(0, 1).toUpperCase()}</span>}
          <span className="ask__title">{toolName(tool)}</span>
          {tool.writes && <span className="ask__badge" data-tone="warning">写入操作</span>}
        </div>
      ) : (
        <div className="ask__row">
          <span className="ask__title">{item.command}</span>
          {counts(item) && <span className="ask__mono">{counts(item)}</span>}
        </div>
      )}
      {tool && tool.args.length > 0 && (
        <dl className="ask__args" data-testid={`tool-args:${item.id}`}>
          {tool.args.map(([key, value]) => <React.Fragment key={key}><dt>{key}</dt><dd>{value}</dd></React.Fragment>)}
        </dl>
      )}
      {item.hosts && item.hosts.length > 0 && <div className="ask__row">{item.hosts.map(host => <span key={host} className="ask__pill">{host}</span>)}</div>}
      {item.diffs?.map(diff => diff.lines.length > 0 ? <DiffView key={diff.path} diff={diff} headless={item.diffs!.length === 1} />
        // Without its lines there is nothing to count either.
        : item.diffs!.length > 1 && <p key={diff.path} className="ask__small ask__mono">{diff.path}</p>)}
      {!whole && item.type === "file_change" && !item.diffs?.some(diff => diff.lines.length > 0 || diff.kind === "delete") && <p className="ask__small">这台机器没有报告改动的内容。</p>}
      {reason}
      {item.type !== "command" && item.cwd && item.cwd !== "." && <p className="ask__small ask__mono">目录：{item.cwd}</p>}
      {item.grants && (
        <div className="ask__box">
          批准后还会允许：
          {item.grants.map(line => <span key={line} className="ask__mono">{line}</span>)}
        </div>
      )}
      {item.scopeSummary && <DispatchScope id={item.id} scope={item.scopeSummary} />}
      {item.tasks?.map((task, index) => (
        <div key={index} className="ask__box ask-task" data-testid={`approval-task:${item.id}:${index}`}>
          <span className="ask__small">{task.where.join(" · ")}</span>
          <span className="ask-task__text">{task.text}</span>
        </div>
      ))}
    </>
  );
}

function FullAccessDialog({ access, others, onApprove, onClose }: { access: FullAccess; others: number; onApprove: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const settled = useSettled("full-access");
  const home = access.folder === "~" || /^\/(?:Users|home)\/[^/]+\/?$/.test(access.folder);
  const known = home || /^[/~]/.test(access.folder);
  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    let on = false;
    try {
      await access.turnOn();
      on = true;
      await onApprove();
      onClose();
    } catch (reason) {
      setError(`${on ? "权限已切换，但当前审批发送失败" : "切换权限失败，未批准当前请求"}：${errorText(reason)}`);
      setBusy(false);
    }
  };
  return (
    <Modal
      id="full-access-confirm-dialog" title="确认开启「本线程不再询问」" busy={busy} onClose={onClose}
      footer={request => (
        <>
          <Button testId="full-access-confirm-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
          <Button testId="full-access-confirm-submit" label="确认开启并批准" busyLabel="正在切换并批准…" variant="danger" busy={busy} disabled={!settled} onClick={confirm} />
        </>
      )}
    >
      <p>将先把本线程权限切换为「完全放行」（仍遵守禁止规则与沙箱限制），切换成功后再批准当前这条请求。</p>
      <div className="ask__box">
        <span>机器：{access.machine}</span>
        <span className="ask__mono">工作目录：{access.folder}</span>
        <span className={home ? "ask__warn" : undefined}>是否主目录（~）：{home ? "是，放行范围较大" : known ? "否" : "未知"}</span>
        <span className={access.dirty ? "ask__warn" : undefined}>
          未提交 Git 改动：{access.dirty === undefined ? "未知" : access.dirty ? "有，建议先确认或使用新工作树" : "无"}
        </span>
      </div>
      {others > 0 && <p className="ask__small">其余已在等待的 {others} 条审批仍需单独处理。</p>}
      {error && <CardError testId="full-access-confirm-error">{error}</CardError>}
    </Modal>
  );
}

export interface ApprovalCardProps {
  item: ApprovalItem;
  highlighted?: boolean;
  onApprove: (itemId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
  machine?: string | undefined;
  runtime?: string | undefined;
  /** Where a command runs, such as "bosun · main". */
  place?: string | undefined;
  /** How many other requests wait. */
  others?: number;
  /** Set while another request is open: this one is a line that opens it. */
  onShow?: (() => void) | undefined;
  fullAccess?: FullAccess | undefined;
  /** Forgets an approval that was given for more than this time. */
  onRevoke?: ((rule: string) => Promise<void>) | undefined;
}

export function ApprovalCard({ onShow, ...props }: ApprovalCardProps) {
  const { item, highlighted } = props;
  if (item.state !== "pending") return <ApprovalReceipt item={item} highlighted={highlighted} onRevoke={props.onRevoke} />;
  if (onShow) return <QueuedApproval item={item} highlighted={highlighted} onShow={onShow} />;
  return <OpenApproval key={item.requestId} {...props} />;
}

type Pressed = ApprovalDecision | "feedback";

function OpenApproval({ item, highlighted, onApprove, machine, runtime, place, others = 0, fullAccess }: Omit<ApprovalCardProps, "onShow">) {
  const { id } = item;
  const [sending, setSending] = useState<Pressed>();
  const inFlight = useRef(false);
  const [error, setError] = useState<string>();
  // All of it is there from the start. Who folds it has to open it again before they approve.
  const [unfolded, setUnfolded] = useState(true);
  const [menu, setMenu] = useState(false);
  const [scope, setScope] = useState<ApprovalScopeName>();
  const [fullOpen, setFullOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const more = useRef<HTMLSpanElement>(null);
  const settled = useSettled(`${item.requestId}|${item.bindDigest}`);
  const scopeSettled = useSettled(`${item.bindDigest}|${scope ?? ""}`);

  // The card changes when the machine's record says so. Until then nobody can answer twice.
  useEffect(() => {
    if (!sending) return;
    const timer = setTimeout(() => { inFlight.current = false; setSending(undefined); }, CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [sending]);

  const send = async (decision: ApprovalDecision, words?: string, pressed: Pressed = decision) => {
    // A second press can come before the next render.
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(pressed);
    setError(undefined);
    try {
      await onApprove(id, decision, words);
    } catch (reason) {
      inFlight.current = false;
      setSending(undefined);
      if (pressed === "approve_once" && fullOpen) throw reason;
      setError(errorText(reason));
    }
  };

  const locked = !settled || sending !== undefined;
  const lines = item.command.split("\n");
  const folds = item.type === "command" && (lines.length > FOLD_LINES || item.command.length > FOLD_CHARS);
  const folded = folds && !unfolded;
  const preview = folded ? clip(lines.slice(0, FOLD_LINES).join("\n"), FOLD_CHARS) : item.command;
  const hiddenLines = lines.length - preview.split("\n").length;
  const scopes = offeredScopes(item);
  const words = feedback.trim();
  const nextTurn = item.declineNote === "next_turn";
  const face = (decision: Pressed, label: string, working: string) => (sending === decision ? working : label);

  // What the person wrote goes along, whichever way they refuse.
  const decline = () => send("decline", words || undefined);
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.key !== "Backspace" && event.key !== "Escape") || event.repeat || !(event.target as HTMLElement).closest("[data-decides]")) return;
    event.preventDefault();
    event.stopPropagation();
    if (!locked) void decline();
  };

  return (
    <>
      <Card
        id={id} testId={`approval-card:${id}`} label={`需要你批准：${askedFor(item)}`} ring="warning" icon="shield" highlighted={highlighted}
        origin={{ what: "需要批准", machine: machine ?? item.who, runtime }} badge={{ text: "等你批准", tone: "warning" }}
      >
        <ApprovalBody item={item} place={place} shownCommand={preview} />
        {folded && (
          <p className="ask__small" data-testid={`command-hidden:${id}`}>
            还有 {hiddenLines > 0 ? `${hiddenLines} 行` : `${item.command.length - preview.length + 1} 个字符`}未显示，展开后才能批准
          </p>
        )}
        <div className="ask__row ask__decide" onKeyDown={onKeyDown}>
          <Choice
            testId={`approve-once:${id}`} label={face("approve_once", "批准一次", "正在批准…")} variant="primary" hint="⏎" decides
            busy={sending === "approve_once"} disabled={locked || folded} onClick={() => send("approve_once")}
          />
          {(scopes.length > 0 || (fullAccess && !item.onceOnly)) && (
            <span ref={more}>
              <Choice testId={`allow-menu:${id}`} label="允许更多" trailing="chevron-down" disabled={locked} onClick={() => setMenu(!menu)} />
            </span>
          )}
          <Choice testId={`decline-btn:${id}`} label={face("decline", "拒绝", "正在拒绝…")} hint="⌫ Esc" decides busy={sending === "decline"} disabled={locked} onClick={decline} />
          {item.canStopTurn && (
            <Choice testId={`stop-turn:${id}`} label={face("cancel", "停止这一轮", "正在停止…")} decides busy={sending === "cancel"} disabled={locked} onClick={() => send("cancel")} />
          )}
          {folds && (
            <Choice testId={`command-toggle:${id}`} label={unfolded ? "收起" : "展开"} variant="tertiary" compact {...(unfolded ? {} : { trailing: "chevron-down" })} onClick={() => setUnfolded(!unfolded)} />
          )}
        </div>
        {error && <CardError testId={`approval-error:${id}`}>{error}</CardError>}
        {scope && (
          <div className="ask__box" data-testid={`remember:${id}`}>
            <span className="ask-remember">将记住这一个精确操作：{exactAction(item)} · 范围：{SCOPES[scope].place}</span>
            <div className="ask__row">
              <Choice
                testId={`remember-confirm:${id}`} label={face(SCOPES[scope].decision, "确认", "正在批准…")} variant="primary" compact
                busy={sending === SCOPES[scope].decision} disabled={locked || folded || !scopeSettled} onClick={() => send(SCOPES[scope].decision)}
              />
              <Choice testId={`remember-cancel:${id}`} label="取消" variant="tertiary" compact disabled={sending !== undefined} onClick={() => setScope(undefined)} />
            </div>
          </div>
        )}
        {item.declineNote !== "none" && (
          <form className="ask__row" onSubmit={event => { event.preventDefault(); if (words && !locked) void send("decline", words, "feedback"); }}>
            <label className="ask__field">
              <input
                data-testid={`deny-feedback:${id}`} aria-label={nextTurn ? "拒绝说明（提交后发起下一轮）" : "拒绝并说明"} disabled={sending !== undefined}
                placeholder={nextTurn ? "填写拒绝说明" : "拒绝，并告诉它怎么做（例如：先部署到 staging）"}
                value={feedback} onChange={event => setFeedback(event.target.value)}
              />
              {!nextTurn && <Kbd>⏎</Kbd>}
            </label>
            {nextTurn && <Choice testId={`deny-feedback-send:${id}`} label="拒绝并发起下一轮" variant="tertiary" submit busy={sending === "feedback"} disabled={locked || !words} />}
          </form>
        )}
      </Card>
      {others > 0 && <p className="ask__more" data-testid={`approval-more:${id}`}>还有 {others} 个在等你</p>}
      {menu && (
        <Menu
          label="允许更多" testId={`allow-scopes:${id}`} width={300} align="start" anchor={more} onClose={() => setMenu(false)}
          items={[
            ...scopes.map(name => ({ id: `approve-${name}:${id}`, label: SCOPES[name].title, note: SCOPES[name].note, onSelect: () => setScope(name) })),
            fullAccess && !item.onceOnly && {
              id: `allow-full-access:${id}`, label: "本线程不再询问", note: fullAccess.blocked ?? (folded ? "请先展开并看完整条命令" : "将本线程切换为「完全放行」后再批准此请求"),
              disabled: fullAccess.blocked !== undefined || folded, onSelect: () => setFullOpen(true),
            },
          ]}
        />
      )}
      {fullOpen && fullAccess && <FullAccessDialog access={fullAccess} others={others} onApprove={() => send("approve_once")} onClose={() => setFullOpen(false)} />}
    </>
  );
}
