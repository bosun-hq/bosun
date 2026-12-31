import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import {
  buildModelChoice,
  defaultEffortForModel,
  effortLabel,
  isOrchestrator,
  formatModelChoiceLabel,
  modelChoiceParts,
  runtimeCatalogs,
  runtimeMeta,
  unreadCatalogs,
  unreadRuntimes,
  type Machine,
  type ModelCatalog,
  type ModelChoice,
  type RuntimeId,
} from "@bosun/client-core";
import { composes } from "./composing.ts";
import { BottomSheet, SegmentedControl } from "./Primitives.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { ThinkingLevel } from "./ThinkingLevel.tsx";
import { usePopoverPlacement } from "./usePopoverPlacement.ts";
import { ActionButton, Button } from "./kit.tsx";
import { rememberChoice, rememberedChoice } from "../state/last-model.ts";

export interface ModelPickerProps {
  machine: Machine | null | undefined;
  value: ModelChoice | null;
  /** True inside an existing thread (runtime switch asks confirmation). */
  inThread?: boolean;
  /** A turn is running. The machine changes the runtime of a thread only between turns. */
  running?: boolean;
  /** Compact mobile trigger that takes only remaining toolbar width without overlapping siblings. */
  compact?: boolean;
  /** Incrementing signal to open the picker programmatically (e.g. `/model`). */
  openRequest?: number;
  onSelect: (choice: ModelChoice) => void | Promise<void>;
  onOpenMachineSettings?: () => void;
  /** Lets the machine look again whether its agents are signed in. */
  onRecheck?: (() => Promise<void>) | undefined;
}

function useRecheck(onRecheck: () => Promise<void>) {
  const [state, setState] = useState<"idle" | "busy" | "failed" | "done">("idle");
  const check = async () => {
    setState("busy");
    await onRecheck().then(() => setState("done"), () => setState("failed"));
  };
  return { state, check };
}

/** A model whose levels the machine has not read yet. That says nothing about whether it has any. */
function UnreadLevels({ name, reachable, onRecheck }: { name: string; reachable: boolean; onRecheck?: (() => Promise<void>) | undefined }) {
  const { state, check } = useRecheck(onRecheck ?? (() => Promise.resolve()));
  const text = state === "busy" ? `正在读取 ${name} 的思考强度…`
    : !reachable ? `机器离线，暂时读不到 ${name} 的思考强度`
    : state === "failed" ? `没有读到 ${name} 的思考强度，请重试`
    : state === "done" ? `还没有读到 ${name} 的思考强度。读到后会自动显示`
    : `还不知道 ${name} 有哪些思考强度`;
  return (
    <div className="bosun-think bosun-think--none" data-testid="model-effort-unread" role="status">
      <span>{text}</span>
      {onRecheck && (
        <Button testId="model-effort-retry" label="重新读取" busyLabel="读取中…" compact busy={state === "busy"} disabled={!reachable} onClick={check} />
      )}
    </div>
  );
}

/** An agent that cannot be offered, because its sign-in could not be read. */
function UnreadRuntime({ name, reachable, onRecheck }: { name: string; reachable: boolean; onRecheck: () => Promise<void> }) {
  const { state, check } = useRecheck(onRecheck);
  return (
    <div className="bosun-model-unread" data-testid="model-unread">
      <span>
        {!reachable ? `机器离线，暂时无法检测 ${name}` : state === "failed" ? `${name} 检测失败，请重试` : `${name} 登录状态暂时无法确认`}
      </span>
      <Button testId="model-recheck" label="重新检测" busyLabel="正在检测…" compact busy={state === "busy"} disabled={!reachable} onClick={check} />
    </div>
  );
}

/**
 * Exact faithful port of `apps/client/src/ui/ModelPicker.tsx` (desktop anchored popover) and
 * `apps/client/src/ui/mobile/ModelSheet.tsx` (narrow `< 600px` bottom sheet).
 *
 * - Real `<RuntimeLogo />` marks in trigger and runtime segmented tabs.
 * - Real machine-specific catalogs (`runtimeCatalogs(machine)`), real version, real quota,
 *   real context/description, real per-model `efforts` (zero fake effort levels), and real
 *   `fastOutput` availability (hidden when unsupported by the selected model).
 * - The thinking level is Bosun's own control (`ThinkingLevel`), always in view under the list.
 *   Picking a model keeps the picker open, so that its level can be set next, also for another runtime.
 * - Inside a thread another runtime takes over only when that is confirmed, in the same picker. Until then the model
 *   and level picked for it are only noted here, and the trigger keeps naming what the thread runs on.
 * - Each runtime opens with what was used last with it on this device.
 */
export function ModelPicker({
  machine,
  value: givenValue,
  inThread = false,
  running = false,
  compact = false,
  openRequest = 0,
  onSelect,
  onOpenMachineSettings,
  onRecheck,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<RuntimeId | null>(null);
  /** What was picked for another runtime of this thread, and is not confirmed yet. */
  const [pendingSwitch, setPendingSwitch] = useState<ModelChoice | null>(null);
  const [busy, setBusy] = useState(false);
  /** The runtime of the thread is being changed. Nothing else is taken until that is over. */
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 600 : false,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastOpenReq = useRef(openRequest);
  /** The choice just made, shown until the thread reports it. */
  const [draft, setDraft] = useState<ModelChoice | null>(null);
  const inFlight = useRef(false);
  const queued = useRef<ModelChoice | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsNarrow(window.innerWidth < 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const placement = usePopoverPlacement(rootRef, open && !isNarrow, 512);

  const catalogs = useMemo<ModelCatalog[]>(() => runtimeCatalogs(machine), [machine]);

  // A session started without a model runs on its agent's default, so that one is shown with its thinking levels.
  const value = useMemo<ModelChoice | null>(() => {
    if (!givenValue) return givenValue;
    const catalog = catalogs.find(c => c.runtimeId === givenValue.runtimeId);
    // Some agents say "default" when nobody picked a model.
    const named = givenValue.model && (givenValue.model !== "default" || catalog?.models.some(m => m.id === "default"));
    if (named) return givenValue;
    const model = catalog?.models.find(m => m.id === catalog.defaultModel);
    return model ? { ...givenValue, model: model.id } : givenValue;
  }, [givenValue, catalogs]);

  // Reset active tab whenever machine or chosen runtime changes so stale tabs never linger
  const machineId = useRef(machine?.id);
  useEffect(() => {
    const moved = machineId.current !== machine?.id;
    machineId.current = machine?.id;
    setTab(null);
    // The change that was asked for here arrives before its answer. What was picked after it still counts.
    if (inFlight.current && !moved) return;
    setPendingSwitch(null);
    setDraft(null);
    setError(null);
    queued.current = null;
  }, [machine?.id, value?.runtimeId]);

  // What was read is done with. A failure that comes while the picker is closed waits for the next look.
  useEffect(() => { if (!open) setError(null); }, [open]);

  /** Opens on what waits for its confirmation, or else on what is used. */
  const show = () => {
    setTab(pendingSwitch?.runtimeId ?? value?.runtimeId ?? catalogs[0]?.runtimeId ?? null);
    setOpen(true);
  };

  useEffect(() => {
    if (openRequest > lastOpenReq.current) {
      lastOpenReq.current = openRequest;
      if (!machine) return;
      if (catalogs.length === 0) {
        onOpenMachineSettings?.();
        return;
      }
      show();
    }
  }, [openRequest, machine, catalogs, value?.runtimeId, onOpenMachineSettings]);

  // Close the desktop popover on an outside click
  useEffect(() => {
    if (!open || isNarrow) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    // A menu opened from the keyboard has no mouse press, but it still replaces this one.
    document.addEventListener("click", onPointerDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("click", onPointerDown, true);
    };
  }, [open, isNarrow]);

  const activeCatalog = useMemo(() => {
    const preferred = tab ?? value?.runtimeId;
    return catalogs.find(c => c.runtimeId === preferred) ?? catalogs[0] ?? null;
  }, [catalogs, tab, value?.runtimeId]);

  /** What the picker shows for the runtime in view: the pick on its way, what is used, or what was used last with it. */
  const shown = useMemo<ModelChoice | null>(() => {
    if (!activeCatalog) return null;
    const { runtimeId } = activeCatalog;
    if (draft?.runtimeId === runtimeId) return draft;
    if (value?.runtimeId === runtimeId) return value;
    if (pendingSwitch?.runtimeId === runtimeId) return pendingSwitch;
    return activeCatalog.models.length > 0 ? rememberedChoice(activeCatalog) : null;
  }, [activeCatalog, draft, value, pendingSwitch]);
  /** The runtime in view is not the one in use. */
  const elsewhere = Boolean(activeCatalog && value && activeCatalog.runtimeId !== (draft ?? value).runtimeId);

  // Exact match only: a model that left the catalog gets neither a false checkmark nor another model's levels.
  const selectedModel = activeCatalog?.models.find(m => m.id === shown?.model);

  // Without a level of its own the session runs at the model's default, which not every agent names.
  const levelOf = (choice: ModelChoice | null) =>
    selectedModel?.efforts?.find(e => e.id === choice?.effort)?.id ?? defaultEffortForModel(selectedModel);
  const currentEffort = levelOf(shown);
  // Only a level that was picked goes along to another model.
  const pickedEffort = shown?.effort;
  /** What was said last about a level that the new model lacks. */
  const [dropped, setDropped] = useState<{ model: string; text: string } | null>(null);

  const reported = Boolean(draft && value && draft.runtimeId === value.runtimeId && draft.model === value.model
    && (!draft.effort || draft.effort === value.effort) && Boolean(draft.fast) === Boolean(value.fast));
  useEffect(() => {
    if (!draft || busy) return;
    if (reported) {
      setDraft(null);
      return;
    }
    // The thread's own report can come a moment after the machine accepts the change.
    const timer = setTimeout(() => setDraft(null), 3000);
    return () => clearTimeout(timer);
  }, [draft, reported, busy]);

  // What is picked keeps its name while its agent's sign-in cannot be read.
  const named = useMemo(() => [...catalogs, ...unreadCatalogs(machine)], [catalogs, machine]);
  const used = draft ?? value;
  const visibleChoice = Boolean(used && named.some(c => c.runtimeId === used.runtimeId));
  const triggerParts = used && visibleChoice ? modelChoiceParts(used, named) : null;
  const triggerLabel = used && visibleChoice ? formatModelChoiceLabel(used, named) : "选择模型";
  /** What the closed picker still has to say. */
  const unsettled = open ? null : error ? "未切换" : pendingSwitch ? "待确认" : null;

  /** Hands a choice on. One that is made while the last is still being saved goes next, and only the newest does. */
  const applyChoice = (choice: ModelChoice, closeAfter: boolean): Promise<void> | undefined => {
    if (inFlight.current) {
      queued.current = choice;
      return;
    }
    setError(null);
    const failed = (cause: unknown) => {
      setDraft(null);
      const code = (cause as { code?: unknown } | null)?.code;
      setError(value && choice.runtimeId !== value.runtimeId && code === "busy"
        ? `这一轮或排队的消息还没有处理完，结束后再换到 ${choice.runtime}。`
        : "无法切换模型，请重试。当前设置未改变。");
    };
    const applied = () => {
      // Going back to the runtime before finds what it ran with.
      if (value && value.runtimeId !== choice.runtimeId) rememberChoice(value);
      // Another runtime can have been picked while this was on its way. That still waits for its confirmation.
      setPendingSwitch(pending => (pending?.runtimeId === choice.runtimeId ? null : pending));
      if (closeAfter) setOpen(false);
    };
    try {
      const result = onSelect(choice);
      if (!result || typeof result.then !== "function") {
        applied();
        return;
      }
      inFlight.current = true;
      setBusy(true);
      return result
        // What was picked meanwhile counts, not what became of the pick before it.
        .then(applied, cause => { if (!queued.current) failed(cause); })
        .finally(() => {
          inFlight.current = false;
          setBusy(false);
          const next = queued.current;
          queued.current = null;
          if (next) void applyChoiceRef.current(next, false);
        });
    } catch (cause) {
      failed(cause);
    }
  };

  const applyChoiceRef = useRef(applyChoice);
  applyChoiceRef.current = applyChoice;

  /** Every pick of a model, a level or the speed comes through here. */
  const choose = (choice: ModelChoice, closeAfter = false) => {
    if (switching) return;
    if (inThread && value && choice.runtimeId !== value.runtimeId) {
      setError(null);
      setPendingSwitch(choice);
      return;
    }
    // Without a report to wait for there is nothing to bridge.
    const done = applyChoice(choice, closeAfter);
    if (done || inFlight.current) setDraft(choice);
    return done;
  };

  const handleSelectModel = (catalog: ModelCatalog, modelId?: string) => {
    const same = shown?.runtimeId === catalog.runtimeId;
    const wanted = same ? pickedEffort : undefined;
    const nextChoice = buildModelChoice(catalog, modelId, wanted, same ? shown?.fast : false);
    const next = catalog.models.find(m => m.id === nextChoice.model);
    setDropped(wanted && next && nextChoice.effort !== wanted && !next.effortsUnread
      ? {
        model: next.id,
        text: next.efforts?.length
          ? `${next.name} 没有「${effortLabel(wanted)}」，已改用${nextChoice.effort ? `「${effortLabel(nextChoice.effort)}」` : "它的默认强度"}`
          : `${next.name} 不能调思考强度，「${effortLabel(wanted)}」不再生效`,
      }
      : null);
    void choose(nextChoice, !modelId);
  };

  const handleSelectEffort = (effortId: string) => {
    if (!activeCatalog || !selectedModel) return;
    setDropped(null);
    void choose(buildModelChoice(activeCatalog, selectedModel.id, effortId, shown?.fast));
  };

  const handleToggleFast = (): Promise<void> | undefined => {
    if (!activeCatalog || !selectedModel?.fastOutput) return;
    return choose(buildModelChoice(activeCatalog, selectedModel.id, pickedEffort, !shown?.fast));
  };

  /** Goes over to the runtime in view, with what the picker shows for it. */
  const takeOver = (): Promise<void> | undefined => {
    if (!shown || switching) return;
    if (!inThread) return applyChoice(shown, true);
    setPendingSwitch(shown);
    const done = applyChoice(shown, true);
    if (!done) return;
    setSwitching(true);
    return done.finally(() => setSwitching(false));
  };
  const cancelSwitch = () => {
    setPendingSwitch(null);
    setError(null);
    setDropped(null);
    setTab(value?.runtimeId ?? null);
  };

  // The native client's keys: ⌥1 to ⌥4 pick a model, ↑ and ↓ move between them, ← and → change the thinking level.
  const onKey = (e: KeyboardEvent) => {
    if (composes(e)) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (!activeCatalog) return;
    const digit = /^Digit([1-4])$/.exec(e.code);
    if (e.altKey && digit) {
      const model = activeCatalog.models[Number(digit[1]) - 1];
      if (!model) return;
      e.preventDefault();
      handleSelectModel(activeCatalog, model.id);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[role=option]") ?? [])];
      if (rows.length === 0) return;
      e.preventDefault();
      const focused = rows.indexOf(document.activeElement as HTMLElement);
      const from = focused >= 0 ? focused : rows.findIndex(row => row.getAttribute("aria-selected") === "true");
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next = from < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, from + step));
      rows[next]!.focus();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && selectedModel?.efforts?.length) {
      // The tabs and the slider move with the arrow keys themselves.
      if ((document.activeElement as HTMLElement | null)?.closest("[role=tablist], [role=slider]")) return;
      e.preventDefault();
      const at = selectedModel.efforts.findIndex(x => x.id === currentEffort);
      const next = selectedModel.efforts[at < 0 ? 0 : at + (e.key === "ArrowRight" ? 1 : -1)];
      if (next) handleSelectEffort(next.id);
    }
  };
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;
  useEffect(() => {
    if (!open || isNarrow) return;
    const listen = (e: KeyboardEvent) => onKeyRef.current(e);
    document.addEventListener("keydown", listen, true);
    return () => document.removeEventListener("keydown", listen, true);
  }, [open, isNarrow]);

  // Opens at the selected model instead of the top of a long list.
  useEffect(() => {
    const list = listRef.current;
    const row = open ? list?.querySelector<HTMLElement>("[aria-selected=true]") : null;
    if (list && row) list.scrollTop = Math.max(0, row.offsetTop - list.offsetTop - (list.clientHeight - row.offsetHeight) / 2);
  }, [open, activeCatalog?.runtimeId]);

  if (!machine) {
    return null;
  }

  const unread = onRecheck
    ? unreadRuntimes(machine).map(({ id }) => (
      <UnreadRuntime key={id} name={runtimeMeta(id).label} reachable={machine.online && !machine.presenceUnknown} onRecheck={onRecheck} />
    ))
    : [];

  if (catalogs.length === 0) {
    if (unread.length > 0) return <div className="bosun-picker-anchor bosun-picker-anchor--model">{unread}</div>;
    return (
      <div
        className={`bosun-picker-anchor bosun-picker-anchor--model${compact ? " bosun-picker-anchor--model-compact" : ""}`}
      >
        <button
          type="button"
          data-testid="no-runtime-trigger"
          className="bosun-model-empty-pill truncate"
          onClick={() => onOpenMachineSettings?.()}
        >
          去设置里启用或登录
        </button>
      </div>
    );
  }

  const renderPickerContent = (mobileLayout: boolean) => {
    if (!activeCatalog) return null;
    const levels = selectedModel?.efforts ?? [];
    const anyLevels = activeCatalog.models.some(m => m.efforts?.length);
    const showFastToggle = Boolean(selectedModel?.fastOutput);

    return (
      <div className="bosun-model-content" data-testid={mobileLayout ? undefined : "model-picker"}>
        {/* Top section: Runtime segmented tabs + version/quota/manage meta row */}
        <div className={mobileLayout ? "bosun-model-head bosun-model-head--mobile" : "bosun-model-head"}>
          {catalogs.length > 1 ? (
            <SegmentedControl
              role="tablist"
              size={mobileLayout ? "md" : "sm"}
              touch={mobileLayout}
              fullWidth
              label="运行时"
              testId="model-sheet-runtimes"
              value={activeCatalog.runtimeId}
              onChange={nextId => {
                setError(null);
                setTab(nextId);
              }}
              items={catalogs.map(c => ({
                id: c.runtimeId,
                label: c.shortLabel,
                title: c.runtime,
                testId: `model-runtime:${c.runtimeId}`,
                leading: <RuntimeLogo runtime={c.runtime} size={13} testId={`model-logo:${c.runtimeId}`} />,
              }))}
            />
          ) : (
            <div className="bosun-model-single-title" data-testid="model-runtime-title">
              <RuntimeLogo runtime={activeCatalog.runtime} size={14} />
              <span className="truncate">{activeCatalog.shortLabel}</span>
            </div>
          )}

          <div className="bosun-model-meta">
            <div className="bosun-model-meta__left">
              {activeCatalog.version && (
                <span className="mono tabular truncate" data-testid="model-version">
                  {activeCatalog.version}
                </span>
              )}
              {activeCatalog.experimental && (
                <span className="bosun-experimental-tag" data-testid="model-runtime-experimental">
                  实验性
                </span>
              )}
            </div>
            <div className="bosun-model-meta__right">
              {activeCatalog.remainingPct != null && (
                <span
                  data-testid="model-remaining"
                  className="tabular"
                  style={{
                    color:
                      activeCatalog.remainingPct <= 15 || activeCatalog.limited
                        ? "var(--warning-fg)"
                        : "var(--description)",
                    fontWeight: activeCatalog.remainingPct <= 15 ? 500 : 400,
                  }}
                >
                  {activeCatalog.limited ? "已达上限" : `剩余 ${activeCatalog.remainingPct}%`}
                </span>
              )}
              {onOpenMachineSettings && (
                <button
                  type="button"
                  data-testid="model-manage"
                  className="bosun-model-manage-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenMachineSettings();
                  }}
                >
                  管理
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Model list (scrollable, real machine-specific options only) */}
        <div
          ref={listRef}
          role="listbox"
          aria-label="模型"
          data-testid="model-list"
          className="bosun-model-list"
        >
          {activeCatalog.models.length > 0 ? (
            activeCatalog.models.map((m, idx) => {
              const selected = selectedModel?.id === m.id;
              return (
                <button
                  key={`${activeCatalog.runtimeId}:${m.id}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={switching}
                  title={m.description}
                  data-testid={`model-option:${m.id}`}
                  className={`bosun-model-row${selected ? " bosun-model-row--selected" : ""}`}
                  onClick={() => handleSelectModel(activeCatalog, m.id)}
                >
                  <span className="bosun-model-row__body">
                    <span className="bosun-model-row__name">{m.name}</span>
                    {m.description && (
                      <span className="bosun-model-row__desc">{m.description}</span>
                    )}
                  </span>
                  <span className="bosun-model-row__right">
                    {selected ? (
                      <Check size={16} strokeWidth={2} style={{ color: "var(--title)" }} />
                    ) : !mobileLayout && idx < 4 ? (
                      <span className="tabular bosun-model-shortcut">{`⌥${idx + 1}`}</span>
                    ) : null}
                  </span>
                </button>
              );
            })
          ) : (
            <div data-testid="model-unavailable" className="bosun-model-empty-box">
              <div style={{ fontSize: 12.5, color: "var(--description)", marginBottom: 8 }}>
                这台机器尚未提供模型目录
              </div>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="model-use-default"
                disabled={switching}
                onClick={() => handleSelectModel(activeCatalog, undefined)}
              >
                使用默认模型
              </button>
            </div>
          )}
        </div>

        {unread}

        {/* The level's place stays the same size, so that the list doesn't move when another model is picked. */}
        {levels.length > 0 ? (
          <ThinkingLevel levels={levels} value={currentEffort} picked={levels.some(level => level.id === pickedEffort)} onChange={handleSelectEffort} />
        ) : activeCatalog && selectedModel && isOrchestrator(activeCatalog.runtimeId, selectedModel) ? (
          <div className="bosun-think bosun-think--none" data-testid="model-orchestrator">
            <span>规划和执行用哪个模型、各用多少强度，请在那台机器的 agy 里用 /model 设置。Antigravity 没有让 Bosun 读取或修改它们。</span>
          </div>
        ) : selectedModel?.effortsUnread ? (
          <UnreadLevels
            key={selectedModel.id}
            name={selectedModel.name}
            reachable={machine.online && !machine.presenceUnknown}
            onRecheck={onRecheck}
          />
        ) : anyLevels ? (
          <div className="bosun-think bosun-think--none" data-testid="model-no-effort">
            {selectedModel ? `${selectedModel.name} 没有思考强度可调`
              : shown?.model ? `${shown.model} 不在这台机器的模型列表里。选一个模型后，可以在这里调思考强度`
              : "选一个模型后，可以在这里调思考强度"}
          </div>
        ) : null}

        {dropped && dropped.model === selectedModel?.id && (
          <div className="bosun-model-dropped" role="status" data-testid="model-effort-dropped">{dropped.text}</div>
        )}

        {showFastToggle && (
          <ActionButton
            type="button"
            role="switch"
            aria-checked={Boolean(shown?.fast)}
            disabled={busy}
            data-testid="model-fast"
            className={`bosun-model-fast${mobileLayout ? " bosun-model-fast--mobile" : ""}`}
            onClick={handleToggleFast}
          >
            <span className="bosun-model-fast__name">快速输出</span>
            <span className="bosun-model-fast__note">更快，额度消耗更多</span>
            <span className={`bosun-switch${shown?.fast ? " bosun-switch--on" : ""}`}>
              <span className="bosun-switch__thumb" />
            </span>
          </ActionButton>
        )}

        {elsewhere && shown && value && (
          <div className="bosun-model-switch" data-testid="model-switch">
            <span className="bosun-model-switch__text">
              {!inThread ? `还在用 ${triggerLabel}`
                : running ? `这一轮结束后才能换到 ${shown.runtime}`
                : `下一条消息起由 ${shown.runtime} 继续${visibleChoice ? `。现在是 ${triggerLabel}` : ""}`}
            </span>
            {inThread && pendingSwitch && (
              <button type="button" className="btn btn--ghost btn--sm" data-testid="model-switch-cancel" disabled={busy} onClick={cancelSwitch}>
                取消
              </button>
            )}
            <ActionButton
              type="button"
              className="btn btn--primary btn--sm"
              data-testid="model-switch-confirm"
              aria-label={`换到 ${formatModelChoiceLabel(shown, catalogs)}`}
              disabled={busy || (inThread && running)}
              onClick={takeOver}
            >
              {switching ? "切换中…" : `换到 ${activeCatalog.shortLabel}`}
            </ActionButton>
          </div>
        )}

        {error && (
          <div role="alert" style={{ padding: "0 18px 10px", fontSize: 12.5, color: "var(--danger)" }}>
            {error}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`bosun-picker-anchor bosun-picker-anchor--model${compact ? " bosun-picker-anchor--model-compact" : ""}`}
    >
      <button
        type="button"
        data-testid="model-trigger"
        aria-label={`模型：${triggerLabel}`}
        aria-expanded={open}
        title={triggerLabel}
        className={`bosun-model-pill${compact ? " bosun-model-pill--compact" : ""}${open ? " bosun-model-pill--open" : ""}`}
        onClick={() => (open ? setOpen(false) : show())}
      >
        {visibleChoice && used && <RuntimeLogo runtime={used.runtime} size={14} />}
        <span className="bosun-model-pill__text truncate">
          <span>{triggerParts ? triggerParts.name : "选择模型"}</span>
          {triggerParts?.effort && (
            <span className="bosun-model-pill__effort">{` ${triggerParts.effort}`}</span>
          )}
        </span>
        {unsettled && <span className="bosun-model-pill__note" data-state={error ? "error" : undefined} role="status">{unsettled}</span>}
        <ChevronDown size={compact ? 11 : 12} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
      </button>

      {/* Desktop anchored popover (`apps/client/src/ui/ModelPicker.tsx`) */}
      {open && !isNarrow && (
        <div
          className={`bosun-model-popover${placement.below ? " bosun-model-popover--below" : ""}`}
          style={{ maxHeight: placement.maxHeight }}
          role="dialog"
          aria-label="选择模型"
        >
          {renderPickerContent(false)}
        </div>
      )}

      {/* Mobile bottom sheet (`apps/client/src/ui/mobile/ModelSheet.tsx`) */}
      {isNarrow && (
        <BottomSheet
          open={open}
          title="选择模型"
          onClose={() => {
            if (!switching) setOpen(false);
          }}
          testId="model-sheet"
        >
          {renderPickerContent(true)}
        </BottomSheet>
      )}
    </div>
  );
}
