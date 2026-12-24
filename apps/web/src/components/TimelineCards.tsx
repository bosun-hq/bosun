import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileText,
  GitBranch,
  Globe,
  KeyRound,
  ListChecks,
  Lock,
  MessageSquareMore,
  Pencil,
  Plus,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  formatBytes,
  formatClock,
  PERMISSION_MODE_META,
  type ApprovalDecision,
  type ApprovalItem,
  type ArtifactItem,
  type PermissionMode,
  type PlanReviewItem,
  type QuestionAnswer,
  type QuestionItem,
  type ReasoningItem,
  type SecretDelivery,
  type SecretItem,
  type SubtaskItem,
  type ToolRunItem,
} from "@bosun/client-core";
import { DiffView } from "./DiffView.tsx";
import { RuntimeDot, StatusDot } from "./Primitives.tsx";

export function ReasoningRow({ item }: { item: ReasoningItem }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ borderLeft: "2px solid var(--hairline)", paddingLeft: 10 }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          minHeight: 36,
          color: "var(--description)",
          fontSize: 13,
          fontWeight: 500,
        }}
      >
        {open ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
        <span className="tabular">{item.summary}</span>
      </button>
      {open && (
        <p style={{ margin: "4px 0 4px 20px", fontSize: 13, color: "var(--subtitle)", whiteSpace: "pre-wrap" }}>
          {item.text}
        </p>
      )}
    </div>
  );
}

export function ToolRunCard({ item }: { item: ToolRunItem }) {
  const hasFailure = item.steps.some(s => s.status === "failed");
  const [groupOpen, setGroupOpen] = useState(hasFailure);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const s of item.steps) {
      if (s.status === "failed") init[s.id] = true;
    }
    return init;
  });

  const toggleStep = (id: string) =>
    setExpandedSteps(prev => ({ ...prev, [id]: !prev[id] }));

  return (
    <div className="surface-card" data-testid={`tool-run:${item.id}`} style={{ overflow: "hidden" }}>
      <button
        type="button"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen(v => !v)}
        style={{
          width: "100%",
          minHeight: 44,
          padding: "8px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          textAlign: "left",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {groupOpen ? <ChevronDown size={15} strokeWidth={1.8} /> : <ChevronRight size={15} strokeWidth={1.8} />}
          <Wrench size={14} strokeWidth={1.8} style={{ color: hasFailure ? "var(--danger)" : "var(--description)", flexShrink: 0 }} />
          <span className="truncate" style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
            {item.summary}
          </span>
        </div>
        {hasFailure && <span className="badge badge--danger">失败</span>}
      </button>

      {groupOpen && (
        <div style={{ borderTop: "1px solid var(--hairline)" }}>
          {item.steps.map(step => {
            const isOpen = Boolean(expandedSteps[step.id]);
            const failed = step.status === "failed";
            return (
              <div
                key={step.id}
                data-testid={`tool-step:${step.id}`}
                style={{ borderTop: "1px solid var(--hairline)" }}
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggleStep(step.id)}
                  style={{
                    width: "100%",
                    minHeight: 44,
                    padding: "8px 14px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    textAlign: "left",
                    background: failed ? "var(--danger-bg)" : "transparent",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <StatusDot
                      tone={failed ? "danger" : step.status === "running" ? "info" : "success"}
                      pulse={step.status === "running"}
                    />
                    <span className="truncate" style={{ fontSize: 13, color: failed ? "var(--danger)" : "var(--body)" }}>
                      {step.title}
                    </span>
                  </div>
                  <span className="tabular mono" style={{ fontSize: 12, color: "var(--description)", flexShrink: 0 }}>
                    {step.duration}
                  </span>
                </button>
                {isOpen && (
                  <div style={{ padding: "8px 14px 12px 28px", display: "flex", flexDirection: "column", gap: 6 }}>
                    {step.code && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          padding: "6px 8px",
                          borderRadius: 8,
                          background: "var(--bg-medium)",
                          color: "var(--code-fg)",
                          overflowX: "auto",
                        }}
                      >
                        {step.code}
                      </div>
                    )}
                    {step.exitCode !== undefined && step.exitCode !== 0 && (
                      <div className="mono tabular" style={{ fontSize: 12, color: "var(--danger)" }}>
                        exit code {step.exitCode}
                      </div>
                    )}
                    {step.output && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: failed ? "var(--danger-bg)" : "var(--fill-weak)",
                          color: failed ? "var(--danger)" : "var(--subtitle)",
                          fontSize: 12,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {step.output}
                      </pre>
                    )}
                    {step.diff && <DiffView diff={step.diff} />}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ApprovalBatchBar({
  pendingItems,
  busy,
  onApproveAll,
}: {
  pendingItems: ApprovalItem[];
  busy: boolean;
  onApproveAll: (items: ApprovalItem[]) => Promise<void>;
}) {
  const batchable = pendingItems.filter(i => !i.mediated);
  if (batchable.length < 2) return null;

  return (
    <div className="batch-bar" data-testid="approval-batch-bar">
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <ShieldAlert size={16} strokeWidth={1.8} style={{ flexShrink: 0 }} />
        <span style={{ fontSize: 13, fontWeight: 500 }}>
          {batchable.length} 项待审批（逐条独立签名）
        </span>
      </div>
      <button
        type="button"
        className="btn btn--primary btn--sm"
        disabled={busy}
        data-testid="approve-all-btn"
        onClick={() => void onApproveAll(batchable)}
      >
        {busy ? "正在逐条签名…" : `全部批准 (${batchable.length})`}
      </button>
    </div>
  );
}

function ActionCardHeader({
  icon,
  iconTone = "var(--description)",
  title,
  context,
  contextMono = false,
  status,
  testId,
}: {
  icon: React.ReactNode;
  iconTone?: string;
  title: string;
  context?: React.ReactNode;
  contextMono?: boolean;
  status: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="action-card__head" data-testid={testId}>
      <div className="action-card__title-group">
        <span className="action-card__icon" style={{ color: iconTone }} aria-hidden="true">
          {icon}
        </span>
        <span className="action-card__title">{title}</span>
      </div>
      {context && (
        <div
          className={`action-card__context${contextMono ? " mono" : ""}`}
          data-testid={testId ? `${testId}:context` : undefined}
        >
          {context}
        </div>
      )}
      <div className="action-card__status">{status}</div>
    </div>
  );
}

function SubmitError({ testId, message }: { testId: string; message: string }) {
  return (
    <div
      data-testid={testId}
      role="alert"
      style={{
        fontSize: 12,
        color: "var(--danger-fg)",
        padding: "6px 10px",
        borderRadius: 8,
        background: "var(--danger-bg)",
      }}
    >
      {message}
    </div>
  );
}

export function ApprovalCard({
  item,
  highlighted,
  onApprove,
}: {
  item: ApprovalItem;
  highlighted?: boolean;
  onApprove: (itemId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const typeIcon =
    item.type === "file_change" ? <FileCode2 size={16} strokeWidth={1.8} /> :
    item.type === "network" ? <Globe size={16} strokeWidth={1.8} /> :
    item.type === "tool" ? <Wrench size={16} strokeWidth={1.8} /> :
    <Terminal size={16} strokeWidth={1.8} />;

  const typeLabel =
    item.type === "file_change" ? "文件编辑审批" :
    item.type === "network" ? "网络访问审批" :
    item.type === "tool" ? "MCP 工具审批" :
    "命令执行审批";

  const submit = async (decision: ApprovalDecision, note?: string) => {
    if (busy) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await onApprove(item.id, decision, note);
      setDeclining(false);
      setFeedback("");
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const pending = item.state === "pending";

  return (
    <section
      id={`timeline-item-${item.id}`}
      data-testid={`approval-card:${item.id}`}
      className={`action-card${pending ? " action-card--attention" : ""}${highlighted ? " action-card--highlight" : ""}`}
    >
      <ActionCardHeader
        testId={`approval-card-head:${item.id}`}
        icon={typeIcon}
        iconTone={pending ? "var(--warning-fg)" : "var(--description)"}
        title={typeLabel}
        context={item.who}
        status={
          pending ? (
            <span className="badge badge--warning">待审批</span>
          ) : item.state === "approved" ? (
            <span className="badge badge--success">已批准</span>
          ) : (
            <span className="badge badge--danger">已拒绝</span>
          )
        }
      />

      <div className="action-card__body">
        <div
          className="mono"
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--bg-medium)",
            color: "var(--code-fg)",
            fontSize: 12.5,
            wordBreak: "break-all",
          }}
        >
          {item.command}
        </div>
        {item.reason && (
          <div style={{ fontSize: 13, color: "var(--subtitle)" }}>{item.reason}</div>
        )}
        {item.cwd && (
          <div className="mono truncate" style={{ fontSize: 11.5, color: "var(--description)" }}>
            目录：{item.cwd}
          </div>
        )}

        {item.diffs?.map(diff => (
          <DiffView key={diff.path} diff={diff} />
        ))}

        {item.hosts && item.hosts.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {item.hosts.map(h => (
              <span key={h} className="badge badge--neutral mono">{h}</span>
            ))}
          </div>
        )}

        {item.scopeSummary && (
          <div
            data-testid={`approval-scope:${item.id}`}
            style={{
              border: "1px solid var(--hairline)",
              borderRadius: 10,
              background: "var(--bg)",
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--title)" }}>
                合并范围确认 · {item.scopeSummary.taskCount} 项任务
              </span>
              <span className="badge badge--neutral">
                调用方：{PERMISSION_MODE_META[item.scopeSummary.callerMode].shortLabel}
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--body)" }}>{item.scopeSummary.impact}</div>
            {item.scopeSummary.reasons.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {item.scopeSummary.reasons.map(reason => (
                  <span key={reason} className="badge badge--warning">
                    {formatScopeReason(reason)}
                  </span>
                ))}
              </div>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {item.scopeSummary.targets.map((target, idx) => (
                <div
                  key={`${target.machine}-${target.project}-${idx}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "6px 8px",
                    borderRadius: 8,
                    background: "var(--surface)",
                    border: "1px solid var(--hairline)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <Server size={13} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
                    <span style={{ fontWeight: 500, color: "var(--title)" }}>{target.machine}</span>
                    <span className="mono" style={{ color: "var(--description)" }}>
                      {target.project} · {target.runtime}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span className={`badge ${target.trustedAutoAccept ? "badge--success" : "badge--warning"}`}>
                      {target.local
                        ? target.sameWorkspace === false
                          ? "本机跨项目"
                          : "本机工作区"
                        : target.trustedAutoAccept
                          ? "受信远程"
                          : "未受信远程"}
                    </span>
                    <span className="badge badge--neutral">
                      {PERMISSION_MODE_META[target.mode].shortLabel}
                      {target.cap ? ` / 上限 ${PERMISSION_MODE_META[target.cap].shortLabel}` : ""}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {item.tool && (
          <div
            style={{
              border: "1px solid var(--hairline)",
              borderRadius: 10,
              overflow: "hidden",
              fontSize: 12.5,
            }}
          >
            <div
              style={{
                padding: "6px 10px",
                background: "var(--bg-medium)",
                borderBottom: "1px solid var(--hairline)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span className="mono" style={{ color: "var(--title)", fontWeight: 500 }}>
                {item.tool.server}.{item.tool.name}
              </span>
              {item.tool.writes && <span className="badge badge--warning">写入操作</span>}
            </div>
            <div style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 4 }}>
              {item.tool.args.map(([k, v]) => (
                <div key={k} style={{ display: "flex", gap: 8 }}>
                  <span className="mono" style={{ color: "var(--description)", minWidth: 96, flexShrink: 0 }}>
                    {k}
                  </span>
                  <span className="mono" style={{ color: "var(--body)", wordBreak: "break-word" }}>
                    {v}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {submitError && pending && (
          <SubmitError testId={`approval-error:${item.id}`} message={submitError} />
        )}

        {declining && pending && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <input
              type="text"
              className="field"
              placeholder="可选：说明拒绝原因或替代指令"
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn--danger btn--sm"
                disabled={busy}
                onClick={() => void submit("decline", feedback.trim() || undefined)}
              >
                确认拒绝
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setDeclining(false)}
              >
                返回
              </button>
            </div>
          </div>
        )}

        {item.receipt && (
          <div
            data-testid={`approval-receipt:${item.id}`}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 10px",
              borderRadius: 8,
              background: "var(--fill-weak)",
              fontSize: 12,
              color: "var(--description)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={14} strokeWidth={1.8} style={{ color: item.state === "approved" ? "var(--success-fg)" : "var(--danger)" }} />
              <span>
                {item.receipt.by} · {formatClock(item.receipt.at)}
                {item.receipt.feedback ? ` · 「${item.receipt.feedback}」` : ""}
              </span>
            </span>
            <span className="mono tabular">sig:{item.receipt.signaturePreview}</span>
          </div>
        )}
      </div>

      {pending && !declining && (
        <div className="action-card__foot">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy}
            data-testid={`approve-once:${item.id}`}
            onClick={() => void submit("approve_once")}
          >
            批准一次
          </button>
          {!item.onceOnly && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy}
              data-testid={`approve-session:${item.id}`}
              onClick={() => void submit("approve_session")}
            >
              本会话允许
            </button>
          )}
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            data-testid={`decline-btn:${item.id}`}
            onClick={() => setDeclining(true)}
          >
            拒绝
          </button>
        </div>
      )}
    </section>
  );
}

export function QuestionCard({
  item,
  highlighted,
  onAnswer,
}: {
  item: QuestionItem;
  highlighted?: boolean;
  onAnswer: (itemId: string, answer: QuestionAnswer | null) => Promise<void>;
}) {
  const [selections, setSelections] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of item.questions) {
      const rec = q.options.find(o => o.recommended);
      init[q.id] = rec ? [rec.label] : [];
    }
    return init;
  });
  const [others, setOthers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const toggle = (qId: string, label: string, multi: boolean) => {
    setSelections(prev => {
      const cur = prev[qId] ?? [];
      if (!multi) return { ...prev, [qId]: [label] };
      return {
        ...prev,
        [qId]: cur.includes(label) ? cur.filter(x => x !== label) : [...cur, label],
      };
    });
  };

  const send = async (answer: QuestionAnswer | null) => {
    if (busy) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await onAnswer(item.id, answer);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const answer: QuestionAnswer = {};
    for (const q of item.questions) {
      const otherVal = (others[q.id] ?? "").trim();
      answer[q.id] = {
        selected: selections[q.id] ?? [],
        other: otherVal ? otherVal : null,
      };
    }
    return send(answer);
  };

  const waiting = item.state === "waiting";

  return (
    <section
      id={`timeline-item-${item.id}`}
      data-testid={`question-card:${item.id}`}
      className={`action-card${waiting ? " action-card--attention" : ""}${highlighted ? " action-card--highlight" : ""}`}
    >
      <ActionCardHeader
        testId={`question-card-head:${item.id}`}
        icon={<MessageSquareMore size={16} strokeWidth={1.8} />}
        iconTone={waiting ? "var(--info-fg)" : "var(--description)"}
        title="需要你的选择"
        context={`${item.runtime} · ${item.machine}`}
        status={
          <span className={`badge ${waiting ? "badge--info" : "badge--neutral"}`}>
            {waiting ? "待回答" : item.state === "skipped" ? "已跳过" : "已回答"}
          </span>
        }
      />

      <div className="action-card__body">
        {item.questions.map(q => {
          const picked = selections[q.id] ?? [];
          return (
            <div key={q.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                {q.header}：{q.prompt}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {q.options.map(opt => {
                  const active = picked.includes(opt.label);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      disabled={!waiting}
                      onClick={() => toggle(q.id, opt.label, q.multiSelect)}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: 8,
                        minHeight: 44,
                        padding: "8px 12px",
                        borderRadius: 10,
                        border: `1px solid ${active ? "var(--primary)" : "var(--hairline)"}`,
                        background: active ? "var(--fill)" : "var(--bg)",
                        textAlign: "left",
                      }}
                    >
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                            {opt.label}
                          </span>
                          {opt.recommended && <span className="badge badge--success">推荐</span>}
                        </div>
                        {opt.description && (
                          <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                            {opt.description}
                          </div>
                        )}
                      </div>
                      {active && <Check size={16} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0, marginTop: 2 }} />}
                    </button>
                  );
                })}
              </div>
              {q.allowOther && waiting && (
                <input
                  type="text"
                  className="field"
                  placeholder="其他自定义回答（可选）"
                  value={others[q.id] ?? ""}
                  onChange={e => setOthers(prev => ({ ...prev, [q.id]: e.target.value }))}
                />
              )}
            </div>
          );
        })}
        {submitError && waiting && (
          <SubmitError testId={`question-error:${item.id}`} message={submitError} />
        )}
        {item.resolution && (
          <div style={{ fontSize: 12, color: "var(--description)" }}>{item.resolution}</div>
        )}
      </div>

      {waiting && (
        <div className="action-card__foot">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy}
            data-testid={`question-submit:${item.id}`}
            onClick={() => void submit()}
          >
            提交回答
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => void send(null)}
          >
            跳过
          </button>
        </div>
      )}
    </section>
  );
}

export function PlanReviewCard({
  item,
  highlighted,
  onReview,
}: {
  item: PlanReviewItem;
  highlighted?: boolean;
  onReview: (
    itemId: string,
    decision:
      | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
      | { start: false; feedback: string },
  ) => Promise<void>;
}) {
  const defaultModeForItem = (target: PlanReviewItem): PermissionMode =>
    target.allowedModes.includes(target.currentMode)
      ? target.currentMode
      : target.allowedModes[target.allowedModes.length - 1] ?? "auto_edit";
  const initialDecisionsForItem = (target: PlanReviewItem): Record<string, string> => {
    const init: Record<string, string> = {};
    for (const d of target.decisions ?? []) {
      init[d.id] = d.chosen ?? d.recommended ?? d.options[0] ?? "";
    }
    return init;
  };

  const [selectedMode, setSelectedMode] = useState<PermissionMode>(() => defaultModeForItem(item));
  const [showModeChoices, setShowModeChoices] = useState(false);
  const [editingSteps, setEditingSteps] = useState(false);
  const [draftSteps, setDraftSteps] = useState<string[]>(item.steps);
  const [chosenDecisions, setChosenDecisions] = useState<Record<string, string>>(() => initialDecisionsForItem(item));
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = item.state === "waiting";

  // Guard unsaved edits (steps, decision choices, mode override) against periodic snapshot refreshes.
  const lastItemIdRef = useRef(item.id);
  const stepsDirtyRef = useRef(false);
  const decisionsDirtyRef = useRef(false);
  const modeDirtyRef = useRef(false);

  useEffect(() => {
    if (lastItemIdRef.current !== item.id) {
      lastItemIdRef.current = item.id;
      stepsDirtyRef.current = false;
      decisionsDirtyRef.current = false;
      modeDirtyRef.current = false;
      setDraftSteps(item.steps);
      setChosenDecisions(initialDecisionsForItem(item));
      setSelectedMode(defaultModeForItem(item));
      setShowModeChoices(false);
      setEditingSteps(false);
      setRevising(false);
      setFeedback("");
      setSubmitError(null);
      return;
    }
    if (!stepsDirtyRef.current) {
      setDraftSteps(item.steps);
    }
    if (!decisionsDirtyRef.current) {
      setChosenDecisions(initialDecisionsForItem(item));
    }
    if (!modeDirtyRef.current) {
      setSelectedMode(defaultModeForItem(item));
    }
  }, [item.id, item.steps, item.decisions, item.currentMode, item.allowedModes]);

  const effectiveSteps = waiting ? draftSteps : item.steps;
  const completedCount = (item.stepStates ?? []).filter(s => s === "done").length;

  return (
    <section
      id={`timeline-item-${item.id}`}
      data-testid={`plan-card:${item.id}`}
      className={`action-card${waiting ? " action-card--attention" : ""}${highlighted ? " action-card--highlight" : ""}`}
    >
      <ActionCardHeader
        testId={`plan-card-head:${item.id}`}
        icon={<ListChecks size={16} strokeWidth={1.8} />}
        iconTone={waiting ? "var(--warning-fg)" : "var(--success-fg)"}
        title="执行计划"
        context={`${item.runtime} · ${item.machine}`}
        status={
          <>
            {waiting && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                style={{ minHeight: 30, padding: "0 8px", fontSize: 12 }}
                data-testid={`plan-edit-toggle:${item.id}`}
                onClick={() => setEditingSteps(v => !v)}
              >
                <Pencil size={12} strokeWidth={1.8} />
                <span>{editingSteps ? "完成编辑" : "编辑步骤"}</span>
              </button>
            )}
            <span className={`badge ${waiting ? "badge--warning" : item.state === "approved" ? "badge--success" : "badge--neutral"}`}>
              {waiting ? "待确认" : item.state === "approved" ? (item.continuousAutoRun ? "连续执行" : "已启动") : "已发回"}
            </span>
          </>
        }
      />

      <div className="action-card__body">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ fontSize: 14.5, fontWeight: 600, color: "var(--title)" }}>{item.title}</div>
          {item.state === "approved" && item.stepStates && item.stepStates.length > 0 && (
            <span className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
              进度 {completedCount}/{item.stepStates.length}
            </span>
          )}
        </div>

        {waiting && editingSteps ? (
          <div data-testid={`plan-step-editor:${item.id}`} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {draftSteps.map((step, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span className="tabular" style={{ fontSize: 12, color: "var(--description)", width: 18, textAlign: "right", flexShrink: 0 }}>
                  {i + 1}.
                </span>
                <input
                  type="text"
                  className="field"
                  style={{ minHeight: 38, padding: "6px 10px", fontSize: 13 }}
                  data-testid={`plan-step-input:${i}`}
                  value={step}
                  onChange={e => {
                    stepsDirtyRef.current = true;
                    const next = [...draftSteps];
                    next[i] = e.target.value;
                    setDraftSteps(next);
                  }}
                />
                {draftSteps.length > 1 && (
                  <button
                    type="button"
                    className="btn--icon"
                    style={{ minWidth: 36, minHeight: 36 }}
                    aria-label={`删除步骤 ${i + 1}`}
                    onClick={() => {
                      stepsDirtyRef.current = true;
                      setDraftSteps(prev => prev.filter((_, idx) => idx !== i));
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.8} />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              style={{ alignSelf: "flex-start" }}
              data-testid={`plan-add-step:${item.id}`}
              onClick={() => {
                stepsDirtyRef.current = true;
                setDraftSteps(prev => [...prev, ""]);
              }}
            >
              <Plus size={14} strokeWidth={1.8} />
              <span>添加步骤</span>
            </button>
          </div>
        ) : (
          <ol style={{ margin: 0, paddingLeft: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6, color: "var(--body)" }}>
            {effectiveSteps.map((step, i) => {
              const st = item.stepStates?.[i];
              return (
                <li
                  key={i}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 13.5,
                    color: st === "done" ? "var(--description)" : "var(--body)",
                  }}
                >
                  <span
                    className="tabular"
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: 999,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 11.5,
                      fontWeight: 600,
                      flexShrink: 0,
                      marginTop: 1,
                      background: st === "done" ? "var(--success-bg)" : st === "running" ? "var(--info-bg)" : "var(--fill-weak)",
                      color: st === "done" ? "var(--success-fg)" : st === "running" ? "var(--info-fg)" : "var(--description)",
                    }}
                  >
                    {st === "done" ? <Check size={12} strokeWidth={2.2} /> : i + 1}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>{step}</span>
                </li>
              );
            })}
          </ol>
        )}

        {item.decisions && item.decisions.length > 0 && (
          <div
            data-testid={`plan-decisions:${item.id}`}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--bg)",
              border: "1px solid var(--hairline)",
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--subtitle)" }}>
              需要你拍板的决策分歧
            </div>
            {item.decisions.map(dec => {
              const picked = waiting ? (chosenDecisions[dec.id] ?? "") : (dec.chosen ?? dec.recommended ?? "");
              return (
                <div key={dec.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 13, color: "var(--title)", fontWeight: 500 }}>
                    {dec.question}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {dec.options.map(opt => {
                      const active = picked === opt;
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={!waiting}
                          data-testid={`plan-decision:${dec.id}:${opt}`}
                          onClick={() => {
                            decisionsDirtyRef.current = true;
                            setChosenDecisions(prev => ({ ...prev, [dec.id]: opt }));
                          }}
                          style={{
                            minHeight: 36,
                            padding: "4px 10px",
                            borderRadius: 8,
                            fontSize: 12.5,
                            fontWeight: active ? 600 : 400,
                            border: `1px solid ${active ? "var(--primary)" : "var(--hairline)"}`,
                            background: active ? "var(--fill)" : "var(--surface)",
                            color: active ? "var(--title)" : "var(--subtitle)",
                          }}
                        >
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {waiting && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 2 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, color: "var(--description)" }}>
                确认一次后在授权上限内连续推进，不再逐步弹窗
              </span>
              {item.allowedModes.length > 1 && (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  style={{ minHeight: 28, padding: "0 8px", fontSize: 12, color: "var(--subtitle)" }}
                  data-testid={`plan-mode-toggle:${item.id}`}
                  aria-expanded={showModeChoices}
                  onClick={() => setShowModeChoices(v => !v)}
                >
                  <span>执行模式：{PERMISSION_MODE_META[selectedMode].shortLabel}</span>
                  {showModeChoices ? <ChevronDown size={13} strokeWidth={1.8} /> : <ChevronRight size={13} strokeWidth={1.8} />}
                </button>
              )}
            </div>
            {showModeChoices && (
              <div
                data-testid={`plan-mode-choices:${item.id}`}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 6,
                  padding: "6px 8px",
                  borderRadius: 8,
                  background: "var(--bg)",
                  border: "1px solid var(--hairline)",
                }}
              >
                {item.allowedModes.map(mode => {
                  const active = selectedMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`plan-mode:${mode}`}
                      onClick={() => {
                        modeDirtyRef.current = true;
                        setSelectedMode(mode);
                      }}
                      style={{
                        minHeight: 32,
                        padding: "0 10px",
                        borderRadius: 8,
                        fontSize: 12,
                        fontWeight: 500,
                        border: `1px solid ${active ? "var(--primary)" : "var(--hairline)"}`,
                        background: active ? "var(--fill)" : "var(--surface)",
                        color: active ? "var(--title)" : "var(--subtitle)",
                      }}
                    >
                      {PERMISSION_MODE_META[mode].shortLabel}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {submitError && waiting && (
          <SubmitError testId={`plan-error:${item.id}`} message={submitError} />
        )}

        {revising && waiting && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <textarea
              className="field"
              rows={2}
              placeholder="写明需要调整的步骤或约束…"
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={busy || !feedback.trim()}
                onClick={async () => {
                  setBusy(true);
                  setSubmitError(null);
                  try {
                    await onReview(item.id, { start: false, feedback: feedback.trim() });
                    stepsDirtyRef.current = false;
                    decisionsDirtyRef.current = false;
                    modeDirtyRef.current = false;
                    setRevising(false);
                  } catch (err) {
                    setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                发送修改意见
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setRevising(false)}>
                取消
              </button>
            </div>
          </div>
        )}

        {item.resolution && (
          <div
            data-testid={`plan-resolution:${item.id}`}
            style={{
              fontSize: 12,
              color: item.state === "approved" ? "var(--success-fg)" : "var(--description)",
              padding: "6px 10px",
              borderRadius: 8,
              background: item.state === "approved" ? "var(--success-bg)" : "var(--fill-weak)",
            }}
          >
            {item.resolution}
          </div>
        )}
      </div>

      {waiting && !revising && (
        <div className="action-card__foot">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy}
            data-testid={`plan-approve:${item.id}`}
            onClick={async () => {
              setBusy(true);
              setSubmitError(null);
              try {
                const cleanedSteps = draftSteps.map(s => s.trim()).filter(Boolean);
                await onReview(item.id, {
                  start: true,
                  mode: selectedMode,
                  ...(cleanedSteps.length > 0 ? { steps: cleanedSteps } : {}),
                  ...(Object.keys(chosenDecisions).length > 0 ? { decisions: chosenDecisions } : {}),
                });
                stepsDirtyRef.current = false;
                decisionsDirtyRef.current = false;
                modeDirtyRef.current = false;
                setEditingSteps(false);
                setShowModeChoices(false);
              } catch (err) {
                setSubmitError(err instanceof Error ? err.message : "确认计划失败，请重试");
              } finally {
                setBusy(false);
              }
            }}
          >
            确认并执行
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => setRevising(true)}
          >
            反馈重拟
          </button>
        </div>
      )}
    </section>
  );
}

export function SecretCard({
  item,
  highlighted,
  onProvide,
  onDecline,
}: {
  item: SecretItem;
  highlighted?: boolean;
  onProvide: (itemId: string, value: string, delivery: SecretDelivery) => Promise<void>;
  onDecline: (itemId: string) => Promise<void>;
}) {
  // Secret value lives strictly in React component memory and is scrubbed on submit or unmount.
  const [secretValue, setSecretValue] = useState("");
  const defaultDelivery: SecretDelivery = item.consumer ? "use" : item.login ? "runtime_login" : "file";
  const [delivery, setDelivery] = useState<SecretDelivery>(defaultDelivery);
  const [busy, setBusy] = useState(false);
  // Why the machine (or the local core) refused the last attempt. The card stays waiting.
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      setSecretValue("");
    };
  }, [item.id]);

  const waiting = item.state === "waiting";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = secretValue;
    if (!raw.trim() || busy) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await onProvide(item.id, raw, delivery);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
    } finally {
      setSecretValue("");
      setBusy(false);
    }
  };

  const handleDecline = async () => {
    if (busy) return;
    setSecretValue("");
    setBusy(true);
    setSubmitError(null);
    try {
      await onDecline(item.id);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      id={`timeline-item-${item.id}`}
      data-testid={`secret-card:${item.id}`}
      className={`action-card${waiting ? " action-card--attention" : ""}${highlighted ? " action-card--highlight" : ""}`}
    >
      <ActionCardHeader
        testId={`secret-card-head:${item.id}`}
        icon={<KeyRound size={16} strokeWidth={1.8} />}
        iconTone={waiting ? "var(--warning-fg)" : "var(--description)"}
        title="密钥请求"
        context={item.label}
        contextMono
        status={
          <span className={`badge ${waiting ? "badge--warning" : item.state === "saved" ? "badge--success" : "badge--neutral"}`}>
            {waiting
              ? "待提供"
              : item.state === "saved"
                ? "已加密送达"
                : item.state === "deleted"
                  ? "已删除"
                  : "已拒绝"}
          </span>
        }
      />

      <form onSubmit={handleSubmit}>
        <div className="action-card__body">
          <div style={{ fontSize: 13.5, color: "var(--subtitle)" }}>{item.reason}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--description)" }}>
            <Lock size={13} strokeWidth={1.8} />
            <span>
              输入值仅驻留当前页面内存，提交或离开线程立即清空；端到端加密直送 {item.machine}（有效期 {item.ttlHours} 小时）。
            </span>
          </div>

          {waiting && (
            <>
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="field mono"
                data-testid={`secret-input:${item.id}`}
                placeholder={`输入 ${item.label}`}
                value={secretValue}
                onChange={e => setSecretValue(e.target.value)}
              />
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {item.consumer && (
                  <button
                    type="button"
                    data-testid={`secret-delivery:use`}
                    onClick={() => setDelivery("use")}
                    style={{
                      minHeight: 36,
                      padding: "0 10px",
                      borderRadius: 8,
                      fontSize: 12.5,
                      border: `1px solid ${delivery === "use" ? "var(--primary)" : "var(--hairline)"}`,
                      background: delivery === "use" ? "var(--fill)" : "var(--bg)",
                      color: "var(--title)",
                    }}
                  >
                    HTTP 代理使用（默认 · Agent 不可见）
                  </button>
                )}
                {item.login && (
                  <button
                    type="button"
                    onClick={() => setDelivery("runtime_login")}
                    style={{
                      minHeight: 36,
                      padding: "0 10px",
                      borderRadius: 8,
                      fontSize: 12.5,
                      border: `1px solid ${delivery === "runtime_login" ? "var(--primary)" : "var(--hairline)"}`,
                      background: delivery === "runtime_login" ? "var(--fill)" : "var(--bg)",
                      color: "var(--title)",
                    }}
                  >
                    写入运行时登录
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDelivery("file")}
                  style={{
                    minHeight: 36,
                    padding: "0 10px",
                    borderRadius: 8,
                    fontSize: 12.5,
                    border: `1px solid ${delivery === "file" ? "var(--primary)" : "var(--hairline)"}`,
                    background: delivery === "file" ? "var(--fill)" : "var(--bg)",
                    color: "var(--title)",
                  }}
                >
                  0600 临时文件
                </button>
              </div>
            </>
          )}

          {submitError && waiting && (
            <SubmitError testId={`secret-error:${item.id}`} message={submitError} />
          )}

          {item.resolution && (
            <div style={{ fontSize: 12, color: "var(--description)" }}>{item.resolution}</div>
          )}

        </div>

        {waiting && (
          <div className="action-card__foot">
            <button
              type="submit"
              className="btn btn--primary btn--sm"
              disabled={busy || !secretValue.trim()}
              data-testid={`secret-submit:${item.id}`}
            >
              加密发送
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              data-testid={`secret-decline:${item.id}`}
              onClick={() => void handleDecline()}
            >
              拒绝
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

function formatScopeReason(reason: string): string {
  if (reason.startsWith("cross_workspace_project:")) {
    return `跨项目工作区：${reason.slice("cross_workspace_project:".length)}`;
  }
  if (reason.startsWith("untrusted_remote_target:")) {
    return `未受信远程机器：${reason.slice("untrusted_remote_target:".length)}`;
  }
  if (reason.startsWith("explicit_ask_policy:")) {
    return `显式审批策略：${reason.slice("explicit_ask_policy:".length)}`;
  }
  if (reason.startsWith("profile_consent_required:")) {
    return `运行时 Profile 确认：${reason.slice("profile_consent_required:".length)}`;
  }
  if (reason === "previously_declined_retry") return "曾被拒绝的重试需重新确认";
  if (reason === "caller_mode_requires_approval") return "父会话为严格审批模式";
  return reason;
}

export function isSubtaskAttention(item: SubtaskItem): boolean {
  return (
    item.state === "waiting_approval" ||
    item.state === "waiting_input" ||
    item.state === "failed" ||
    item.state === "paused" ||
    item.machineOnline === false
  );
}

const SUBTASK_PHASE_LABELS: Record<NonNullable<SubtaskItem["phase"]>, string> = {
  planning: "规划中",
  building: "实施中",
  testing: "验证中",
  reviewing: "复核中",
  blocked: "已阻塞",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export function SubtaskCard({
  item,
  compact = false,
  activeInRightPane = false,
  onOpenParent,
  onOpenThread,
  onOpenSubtask,
  onReply,
  onApprove,
  onCancel,
  onRetry,
}: {
  item: SubtaskItem;
  compact?: boolean;
  activeInRightPane?: boolean;
  onOpenParent?: (threadId: string) => void;
  onOpenThread?: (threadId: string) => void;
  onOpenSubtask?: (parentThreadId: string, subtask: SubtaskItem) => void;
  onReply?: (subtaskId: string, text: string) => Promise<void>;
  onApprove?: (subtaskId: string, decision: "approve_once" | "decline") => Promise<void>;
  onCancel?: (subtaskId: string) => Promise<void>;
  onRetry?: (subtaskId: string) => Promise<void>;
}) {
  const attention = isSubtaskAttention(item);
  const [replyText, setReplyText] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(attention && !compact);
  const [busy, setBusy] = useState(false);

  const tone =
    item.state === "running" ? "info" :
    item.state === "waiting_approval" || item.state === "waiting_input" || item.state === "paused" ? "warning" :
    item.state === "done" ? "success" :
    item.state === "failed" ? "danger" : "neutral";

  const stateLabel =
    item.state === "running" ? "执行中" :
    item.state === "waiting_approval" ? "待审批" :
    item.state === "waiting_input" ? "待回复" :
    item.state === "queued" ? "排队中" :
    item.state === "done" ? "已完成" :
    item.state === "failed" ? "失败" :
    item.state === "paused" ? "额度暂停" : "已取消";

  const badgeClass =
    item.state === "failed" ? "badge--danger" :
    item.state === "waiting_approval" || item.state === "waiting_input" || item.state === "paused" ? "badge--warning" :
    item.state === "done" ? "badge--success" :
    item.state === "running" ? "badge--info" : "badge--neutral";

  const progressPct = item.progress && item.progress.total > 0
    ? Math.min(100, Math.round((item.progress.completed / item.progress.total) * 100))
    : null;

  const targetThreadId = item.childThreadId ?? item.parentThreadId;
  const canRetry = Boolean(onRetry && (item.canRetry || item.state === "failed" || item.state === "cancelled"));

  return (
    <div
      className="surface-card subtask-card"
      data-testid={`subtask-card:${item.id}`}
      style={{
        padding: "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        borderColor:
          item.state === "failed"
            ? "var(--danger-border)"
            : attention
              ? "var(--warning-border)"
              : "var(--hairline)",
      }}
    >
      <div className="subtask-card__head" data-testid={`subtask-card-head:${item.id}`}>
        <div className="subtask-card__title-group">
          <span className="subtask-card__dot">
            <StatusDot tone={tone} pulse={item.state === "running"} />
          </span>
          <div className={`subtask-card__title${detailsOpen ? " subtask-card__title--expanded" : ""}`}>
            {item.title}
          </div>
        </div>
        <div className="subtask-card__status">
          {item.progress && item.progress.total > 0 && (
            <span className="tabular mono" style={{ fontSize: 12, color: "var(--description)" }}>
              {item.progress.completed}/{item.progress.total}
            </span>
          )}
          <span className={`badge ${badgeClass}`}>{stateLabel}</span>
        </div>
      </div>

      {/* Machine online status + runtime + permission mode + phase */}
      <div className="subtask-card__meta" data-testid={`subtask-card-meta:${item.id}`}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <StatusDot tone={item.machineOnline === false ? "danger" : "success"} />
          <span style={{ color: item.machineOnline === false ? "var(--danger)" : "var(--subtitle)", fontWeight: 500 }}>
            {item.machine}
          </span>
          {item.machineOnline === false && <span className="badge badge--danger" style={{ height: 20 }}>离线</span>}
        </span>
        <span>·</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <RuntimeDot runtime={item.runtime} size={6} />
          <span>{item.runtime}</span>
        </span>
        {item.permissionMode && (
          <>
            <span>·</span>
            <span>{PERMISSION_MODE_META[item.permissionMode].shortLabel}</span>
          </>
        )}
        {item.phase && (
          <>
            <span>·</span>
            <span>{SUBTASK_PHASE_LABELS[item.phase]}</span>
          </>
        )}
        {item.attempt && item.attempt > 1 && (
          <span className="tabular mono">· 第 {item.attempt} 次</span>
        )}
      </div>

      {/* Progress bar */}
      {progressPct !== null && (
        <div
          style={{
            height: 4,
            width: "100%",
            borderRadius: 999,
            background: "var(--fill-weak)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              width: `${progressPct}%`,
              borderRadius: 999,
              background:
                item.state === "failed"
                  ? "var(--danger)"
                  : item.state === "done"
                    ? "var(--success)"
                    : "var(--primary)",
              transition: "width 180ms var(--ease-out)",
            }}
          />
        </div>
      )}

      {/* Current action / summary */}
      <div style={{ fontSize: 13, color: "var(--subtitle)", wordBreak: "break-word" }}>
        {item.currentAction || item.summary}
      </div>

      {/* Dependencies */}
      {item.dependsOn && item.dependsOn.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, fontSize: 11.5, color: "var(--description)" }}>
          <GitBranch size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} />
          <span>依赖：</span>
          {item.dependsOn.map(dep => (
            <span key={dep} className="badge badge--neutral" style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
              {dep}
            </span>
          ))}
        </div>
      )}

      {/* Blocking reason / failure detail */}
      {(item.blockingReason || item.errorDetail) && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 10,
            background: item.state === "failed" ? "var(--danger-bg)" : "var(--warning-bg)",
            border: `1px solid ${item.state === "failed" ? "var(--danger-border)" : "var(--warning-border)"}`,
            color: item.state === "failed" ? "var(--danger)" : "var(--warning-fg)",
            fontSize: 12.5,
            display: "flex",
            flexDirection: "column",
            gap: 4,
            wordBreak: "break-word",
          }}
        >
          {item.blockingReason && <div style={{ fontWeight: 500 }}>阻塞：{item.blockingReason}</div>}
          {item.errorDetail && <div className="mono" style={{ fontSize: 12 }}>{item.errorDetail}</div>}
        </div>
      )}

      {/* Expandable details */}
      {detailsOpen && (
        <div
          data-testid={`subtask-details:${item.id}`}
          style={{
            padding: "8px 10px",
            borderRadius: 10,
            background: "var(--bg)",
            border: "1px solid var(--hairline)",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            fontSize: 12,
            color: "var(--description)",
            wordBreak: "break-word",
          }}
        >
          <div>
            <strong style={{ color: "var(--subtitle)" }}>摘要：</strong>
            {item.summary}
          </div>
          {item.resultSummary && (
            <div>
              <strong style={{ color: "var(--success-fg)" }}>结果：</strong>
              {item.resultSummary}
            </div>
          )}
          <div className="tabular mono">
            父会话：{item.parentThreadTitle} · 最近更新 {formatClock(item.updatedAt)}
          </div>
        </div>
      )}

      {/* Interactive controls */}
      {item.state === "waiting_approval" && onApprove && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingTop: 2 }}>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void onApprove(item.id, "approve_once")}>
            批准子任务
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void onApprove(item.id, "decline")}>
            拒绝
          </button>
        </div>
      )}

      {item.state === "waiting_input" && onReply && (
        <form
          style={{ display: "flex", gap: 8, paddingTop: 2 }}
          onSubmit={async e => {
            e.preventDefault();
            if (!replyText.trim() || busy) return;
            setBusy(true);
            try {
              await onReply(item.id, replyText.trim());
              setReplyText("");
            } finally {
              setBusy(false);
            }
          }}
        >
          <input
            type="text"
            className="field"
            style={{ minHeight: 40 }}
            placeholder={item.pendingPrompt || "回复此子任务…"}
            value={replyText}
            onChange={e => setReplyText(e.target.value)}
          />
          <button type="submit" className="btn btn--primary btn--sm" disabled={!replyText.trim() || busy}>
            回复
          </button>
        </form>
      )}

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", paddingTop: 2 }}>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          style={{ minHeight: 34, padding: "0 8px", fontSize: 12 }}
          data-testid={`subtask-details-toggle:${item.id}`}
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(v => !v)}
        >
          {detailsOpen ? <ChevronDown size={13} strokeWidth={1.8} /> : <ChevronRight size={13} strokeWidth={1.8} />}
          <span>{detailsOpen ? "收起详情" : "展开详情"}</span>
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {canRetry && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              style={{ minHeight: 34 }}
              data-testid={`subtask-retry:${item.id}`}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onRetry?.(item.id);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <RotateCcw size={13} strokeWidth={1.8} />
              <span>重试</span>
            </button>
          )}
          {(item.state === "running" || item.state === "queued") && onCancel && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              style={{ minHeight: 34 }}
              data-testid={`subtask-cancel:${item.id}`}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onCancel(item.id);
                } finally {
                  setBusy(false);
                }
              }}
            >
              取消
            </button>
          )}
          {(onOpenSubtask || onOpenThread || onOpenParent) && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              style={{
                minHeight: 34,
                color: activeInRightPane ? "var(--title)" : "var(--info-fg)",
                background: activeInRightPane ? "var(--fill-weak)" : undefined,
              }}
              aria-current={activeInRightPane ? "true" : undefined}
              data-testid={`subtask-locate:${item.id}`}
              data-subtask-link={item.childThreadId ? "linked" : "unlinked"}
              onClick={() => {
                if (onOpenSubtask) onOpenSubtask(item.parentThreadId, item);
                else (onOpenThread ?? onOpenParent)?.(targetThreadId);
              }}
            >
              {activeInRightPane ? "正在右侧显示" : onOpenSubtask ? "打开子会话" : "定位线程"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function SubtaskOrchestrationGroup({
  title,
  subtasks,
  testId = "thread-subtasks-panel",
  activeRightChildId,
  onOpenParent,
  onOpenThread,
  onOpenSubtask,
  onReply,
  onApprove,
  onCancel,
  onRetry,
}: {
  title: string;
  subtasks: SubtaskItem[];
  testId?: string;
  activeRightChildId?: string | null;
  onOpenParent?: (threadId: string) => void;
  onOpenThread?: (threadId: string) => void;
  onOpenSubtask?: (parentThreadId: string, subtask: SubtaskItem) => void;
  onReply?: (subtaskId: string, text: string) => Promise<void>;
  onApprove?: (subtaskId: string, decision: "approve_once" | "decline") => Promise<void>;
  onCancel?: (subtaskId: string) => Promise<void>;
  onRetry?: (subtaskId: string) => Promise<void>;
}) {
  const [showRoutine, setShowRoutine] = useState(false);

  const attentionItems = subtasks.filter(isSubtaskAttention);
  const routineItems = subtasks.filter(t => !isSubtaskAttention(t));
  const runningCount = routineItems.filter(t => t.state === "running" || t.state === "queued").length;
  const doneCount = routineItems.filter(t => t.state === "done").length;

  return (
    <section
      className="surface-card subtask-group"
      data-testid={testId}
      style={{
        overflow: "hidden",
        borderColor: attentionItems.length > 0 ? "var(--warning-border)" : "var(--hairline)",
      }}
    >
      <div className="subtask-group__head">
        <div className="subtask-group__title-group">
          <span className="subtask-group__title">{title}</span>
          <span className="tabular" style={{ fontSize: 12, color: "var(--description)", flexShrink: 0 }}>
            共 {subtasks.length} 项
          </span>
        </div>
        <div className="subtask-group__badges">
          {attentionItems.length > 0 && (
            <span className="badge badge--warning tabular">{attentionItems.length} 需处理</span>
          )}
          {runningCount > 0 && (
            <span className="badge badge--info tabular">{runningCount} 执行中</span>
          )}
          {doneCount > 0 && (
            <span className="badge badge--success tabular">{doneCount} 完成</span>
          )}
          {onOpenParent && subtasks[0] && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              style={{ minHeight: 32, padding: "0 8px", fontSize: 12, color: "var(--info-fg)" }}
              onClick={() => onOpenParent(subtasks[0]!.parentThreadId)}
            >
              定位父会话
            </button>
          )}
        </div>
      </div>

      <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
        {attentionItems.map(task => (
          <SubtaskCard
            key={task.id}
            item={task}
            activeInRightPane={Boolean(activeRightChildId && task.childThreadId === activeRightChildId)}
            {...(onOpenThread ? { onOpenThread } : {})}
            {...(onOpenSubtask ? { onOpenSubtask } : {})}
            {...(onReply ? { onReply } : {})}
            {...(onApprove ? { onApprove } : {})}
            {...(onCancel ? { onCancel } : {})}
            {...(onRetry ? { onRetry } : {})}
          />
        ))}

        {routineItems.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button
              type="button"
              data-testid={`${testId}:toggle-routine`}
              aria-expanded={showRoutine}
              onClick={() => setShowRoutine(v => !v)}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                width: "100%",
                minHeight: 40,
                padding: "6px 10px",
                borderRadius: 10,
                background: "var(--fill-weak)",
                color: "var(--subtitle)",
                fontSize: 12.5,
                fontWeight: 500,
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {showRoutine ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
                <span>
                  {showRoutine ? "收起" : "展开"} {routineItems.length} 项常规/已完成子任务
                </span>
              </span>
              <span className="tabular" style={{ fontSize: 11.5, color: "var(--description)" }}>
                {[runningCount > 0 ? `${runningCount} 运行` : null, doneCount > 0 ? `${doneCount} 完成` : null].filter(Boolean).join(" · ")}
              </span>
            </button>

            {showRoutine &&
              routineItems.map(task => (
                <SubtaskCard
                  key={task.id}
                  item={task}
                  compact
                  activeInRightPane={Boolean(activeRightChildId && task.childThreadId === activeRightChildId)}
                  {...(onOpenThread ? { onOpenThread } : {})}
                  {...(onOpenSubtask ? { onOpenSubtask } : {})}
                  {...(onReply ? { onReply } : {})}
                  {...(onApprove ? { onApprove } : {})}
                  {...(onCancel ? { onCancel } : {})}
                  {...(onRetry ? { onRetry } : {})}
                />
              ))}
          </div>
        )}
      </div>
    </section>
  );
}

export function ArtifactCard({
  item,
  isOpen = false,
  onOpenPreview,
  onOpenExternal,
}: {
  item: ArtifactItem;
  isOpen?: boolean;
  onOpenPreview?: (artifactId: string) => void;
  onOpenExternal?: (artifactId: string) => Promise<void>;
}) {
  const [openingExternal, setOpeningExternal] = useState(false);

  if (item.state === "deleted") {
    return (
      <div
        className="bosun-artifact-card bosun-artifact-card--deleted"
        data-testid={`artifact-card-deleted:${item.id}`}
      >
        <div className="bosun-artifact-card__icon bosun-artifact-card__icon--deleted">
          <FileText size={16} strokeWidth={1.8} />
        </div>
        <div className="bosun-artifact-card__info">
          <div className="truncate bosun-artifact-card__title bosun-artifact-card__title--deleted">
            {item.title}
          </div>
          <div className="tabular bosun-artifact-card__meta">已删除</div>
        </div>
      </div>
    );
  }

  const canPreview = Boolean(onOpenPreview);

  return (
    <div
      className={`surface-card bosun-artifact-card${isOpen ? " bosun-artifact-card--open" : ""}${canPreview ? " bosun-artifact-card--interactive" : ""}`}
      data-testid={`artifact-card:${item.id}`}
      data-artifact-open={isOpen ? "true" : "false"}
      role={canPreview ? "button" : undefined}
      tabIndex={canPreview ? 0 : undefined}
      aria-label={canPreview ? `预览产物 ${item.title}` : item.title}
      onClick={canPreview ? () => onOpenPreview?.(item.id) : undefined}
      onKeyDown={
        canPreview
          ? e => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenPreview?.(item.id);
              }
            }
          : undefined
      }
    >
      <div className="bosun-artifact-card__lead">
        <div className="bosun-artifact-card__icon">
          <FileText size={17} strokeWidth={1.8} />
        </div>
        <div className="bosun-artifact-card__info">
          <div className="truncate bosun-artifact-card__title">{item.title}</div>
          <div className="tabular bosun-artifact-card__meta">
            v{item.version} · {formatBytes(item.bytes)} · {item.artifactKind.toUpperCase()}
          </div>
        </div>
      </div>

      <div className="bosun-artifact-card__actions">
        {onOpenExternal && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid={`artifact-open-browser:${item.id}`}
            disabled={openingExternal}
            aria-label="在系统浏览器打开"
            onClick={async e => {
              e.stopPropagation();
              setOpeningExternal(true);
              try {
                await onOpenExternal(item.id);
              } finally {
                setOpeningExternal(false);
              }
            }}
          >
            <ExternalLink size={13} strokeWidth={1.8} />
            <span>浏览器打开</span>
          </button>
        )}
        {canPreview && (
          <button
            type="button"
            className={`btn btn--sm ${isOpen ? "btn--primary" : "btn--secondary"}`}
            data-testid={`artifact-preview-btn:${item.id}`}
            onClick={e => {
              e.stopPropagation();
              onOpenPreview?.(item.id);
            }}
          >
            {isOpen ? "已打开" : "预览"}
          </button>
        )}
      </div>
    </div>
  );
}

export function NoticeBanner({
  tone,
  title,
  body,
}: {
  tone: "danger" | "warning" | "info" | "neutral";
  title: string;
  body: string;
}) {
  const styles =
    tone === "danger"
      ? { bg: "var(--danger-bg)", border: "var(--danger-border)", color: "var(--danger)" }
      : tone === "warning"
        ? { bg: "var(--warning-bg)", border: "var(--warning-border)", color: "var(--warning-fg)" }
        : tone === "info"
          ? { bg: "var(--info-bg)", border: "var(--info-border)", color: "var(--info-fg)" }
          : { bg: "var(--fill-weak)", border: "var(--hairline)", color: "var(--subtitle)" };

  return (
    <div
      style={{
        padding: "10px 12px",
        borderRadius: 12,
        background: styles.bg,
        border: `1px solid ${styles.border}`,
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
      }}
    >
      {tone === "danger" || tone === "warning" ? (
        <AlertCircle size={16} strokeWidth={1.8} style={{ color: styles.color, flexShrink: 0, marginTop: 2 }} />
      ) : (
        <CheckCircle2 size={16} strokeWidth={1.8} style={{ color: styles.color, flexShrink: 0, marginTop: 2 }} />
      )}
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: styles.color }}>{title}</div>
        {body && <div style={{ fontSize: 12.5, color: "var(--body)", marginTop: 2 }}>{body}</div>}
      </div>
    </div>
  );
}
