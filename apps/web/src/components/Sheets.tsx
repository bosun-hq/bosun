import React, { useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Cpu } from "lucide-react";
import {
  buildModelChoice,
  PERMISSION_MODE_META,
  permissionModesUpTo,
  runtimeCatalogs,
  type Machine,
  type ModelCatalog,
  type ModelChoice,
  type PermissionMode,
  type RuntimeId,
} from "@bosun/client-core";
import { BottomSheet, EmptyState, RuntimeDot, SegmentedControl } from "./Primitives.tsx";

export function ModelSheet({
  open,
  machine,
  value,
  onSelect,
  onClose,
  onOpenMachineSettings,
}: {
  open: boolean;
  machine: Machine | null | undefined;
  value: ModelChoice | null;
  onSelect: (choice: ModelChoice) => void;
  onClose: () => void;
  onOpenMachineSettings?: () => void;
}) {
  const catalogs = useMemo<ModelCatalog[]>(() => runtimeCatalogs(machine), [machine]);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<RuntimeId | null>(null);

  const activeCatalog = useMemo(() => {
    const preferredId = selectedRuntimeId ?? value?.runtimeId;
    return catalogs.find(c => c.runtimeId === preferredId) ?? catalogs[0] ?? null;
  }, [catalogs, selectedRuntimeId, value?.runtimeId]);

  const activeModel = useMemo(() => {
    if (!activeCatalog) return undefined;
    const matchId = value?.runtimeId === activeCatalog.runtimeId ? value.model : activeCatalog.defaultModel;
    return activeCatalog.models.find(m => m.id === matchId) ?? activeCatalog.models[0];
  }, [activeCatalog, value]);

  const currentEffort =
    value?.runtimeId === activeCatalog?.runtimeId && value?.effort
      ? value.effort
      : activeModel?.defaultEffort ?? activeModel?.efforts?.[0]?.id;

  return (
    <BottomSheet open={open} title="选择模型" onClose={onClose} testId="model-sheet">
      {catalogs.length === 0 ? (
        <EmptyState
          icon={<Cpu size={24} strokeWidth={1.8} />}
          message="当前机器没有已开启且已登录的可用运行时。"
          {...(onOpenMachineSettings
            ? {
                actionLabel: "去机器页查看",
                onAction: () => {
                  onClose();
                  onOpenMachineSettings();
                },
              }
            : {})}
        />
      ) : (
        <>
          {catalogs.length > 1 && activeCatalog ? (
            <SegmentedControl
              label="选择运行时"
              scrollable
              testId="model-sheet-runtimes"
              value={activeCatalog.runtimeId}
              onChange={id => setSelectedRuntimeId(id)}
              items={catalogs.map(c => ({
                id: c.runtimeId,
                label: c.shortLabel,
                leading: <RuntimeDot runtime={c.runtime} size={7} />,
              }))}
            />
          ) : activeCatalog ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 4px" }}>
              <RuntimeDot runtime={activeCatalog.runtime} size={8} />
              <span style={{ fontWeight: 600, color: "var(--title)" }}>{activeCatalog.runtime}</span>
            </div>
          ) : null}

          {activeCatalog && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "0 4px",
                fontSize: 12,
                color: "var(--description)",
              }}
            >
              <span className="mono tabular">
                {activeCatalog.runtime}
                {activeCatalog.version ? ` v${activeCatalog.version}` : ""}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                {activeCatalog.remainingPct != null && (
                  <span
                    className="tabular"
                    style={{
                      color:
                        activeCatalog.remainingPct <= 15 || activeCatalog.limited
                          ? "var(--warning-fg)"
                          : "var(--description)",
                      fontWeight: activeCatalog.remainingPct <= 15 ? 600 : 400,
                    }}
                  >
                    {activeCatalog.limited ? "已达上限" : `剩余 ${activeCatalog.remainingPct}%`}
                  </span>
                )}
                {onOpenMachineSettings && (
                  <button
                    type="button"
                    style={{ color: "var(--subtitle)", fontSize: 12, fontWeight: 500 }}
                    onClick={() => {
                      onClose();
                      onOpenMachineSettings();
                    }}
                  >
                    管理
                  </button>
                )}
              </div>
            </div>
          )}

          {activeCatalog && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                borderTop: "1px solid var(--hairline)",
                maxHeight: 260,
                overflowY: "auto",
              }}
            >
              {activeCatalog.models.map(model => {
                const isSelected =
                  value?.runtimeId === activeCatalog.runtimeId &&
                  (value?.model === model.id || (!value.model && model.id === activeCatalog.defaultModel));
                return (
                  <button
                    key={model.id}
                    type="button"
                    data-testid={`model-option:${model.id}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      minHeight: 52,
                      padding: "10px 8px",
                      borderBottom: "1px solid var(--hairline)",
                      textAlign: "left",
                      background: isSelected ? "var(--fill-weak)" : "transparent",
                    }}
                    onClick={() => {
                      onSelect(buildModelChoice(activeCatalog, model.id, currentEffort));
                      onClose();
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>{model.name}</div>
                      {model.description && (
                        <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                          {model.description}
                        </div>
                      )}
                    </div>
                    {isSelected && <Check size={16} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0 }} />}
                  </button>
                );
              })}
            </div>
          )}

          {activeCatalog && activeModel?.efforts && activeModel.efforts.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                paddingTop: 6,
              }}
            >
              <span style={{ fontSize: 13, color: "var(--subtitle)", fontWeight: 500 }}>思考强度</span>
              <SegmentedControl
                label="思考强度"
                testId="model-sheet-effort"
                value={currentEffort ?? activeModel.efforts[0]!.id}
                onChange={effort => {
                  onSelect(buildModelChoice(activeCatalog, activeModel.id, effort));
                }}
                items={activeModel.efforts.map(e => ({ id: e.id, label: e.label }))}
              />
            </div>
          )}
        </>
      )}
    </BottomSheet>
  );
}

export function ModeSheet({
  open,
  value,
  ceiling = "full_access",
  nativeProfileLocked = false,
  onSelect,
  onClose,
}: {
  open: boolean;
  value: PermissionMode;
  ceiling?: PermissionMode;
  nativeProfileLocked?: boolean;
  onSelect: (mode: PermissionMode) => void;
  onClose: () => void;
}) {
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const [showOtherModes, setShowOtherModes] = useState(false);
  const modes = permissionModesUpTo(ceiling);
  const hasAuto = modes.includes("auto_edit");
  const secondaryModes = modes.filter(m => m !== "auto_edit");
  const expandedOthers = showOtherModes || value !== "auto_edit" || !hasAuto;

  const pickMode = (mode: PermissionMode) => {
    if (mode === "full_access" && value !== "full_access") {
      setConfirmingFullAccess(true);
      return;
    }
    setConfirmingFullAccess(false);
    onSelect(mode);
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      title="执行权限"
      onClose={() => {
        setConfirmingFullAccess(false);
        setShowOtherModes(false);
        onClose();
      }}
      testId="mode-sheet"
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {nativeProfileLocked ? (
          <div
            data-testid="mode-native-profile-lock"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "12px",
              borderRadius: 12,
              border: "1px solid var(--info-border)",
              background: "var(--info-bg)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>
                需确认（agy_native_default）
              </span>
              <span className="badge badge--info">原生配置</span>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--body)", lineHeight: 1.5 }}>
              Antigravity (agy) 使用受控原生配置文件，建线程时仅支持「需确认（approval_required）」模式；哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。切换到 Claude 或 Codex 即可默认使用 Auto 自动编辑。
            </div>
          </div>
        ) : (
        <>
        {hasAuto && (
          <button
            type="button"
            data-testid="mode-option:auto_edit"
            style={{
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 10,
              minHeight: 58,
              padding: "12px 12px",
              borderRadius: 12,
              border: `1px solid ${value === "auto_edit" ? "var(--primary)" : "var(--hairline)"}`,
              background: value === "auto_edit" ? "var(--fill-weak)" : "var(--surface)",
              textAlign: "left",
            }}
            onClick={() => pickMode("auto_edit")}
          >
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>
                  {PERMISSION_MODE_META.auto_edit.label}
                </span>
                <span className="badge badge--success">默认</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--description)", marginTop: 3 }}>
                {PERMISSION_MODE_META.auto_edit.description}
              </div>
            </div>
            {value === "auto_edit" && (
              <Check size={16} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0, marginTop: 2 }} />
            )}
          </button>
        )}

        {hasAuto && secondaryModes.length > 0 && (
          <button
            type="button"
            data-testid="mode-more-toggle"
            aria-expanded={expandedOthers}
            onClick={() => setShowOtherModes(v => !v)}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              minHeight: 40,
              padding: "6px 8px",
              borderRadius: 10,
              color: "var(--subtitle)",
              fontSize: 12.5,
              fontWeight: 500,
              background: "var(--bg)",
            }}
          >
            <span>更多权限策略（只读 / 严格审批 / 完全访问）</span>
            {expandedOthers ? <ChevronDown size={15} strokeWidth={1.8} /> : <ChevronRight size={15} strokeWidth={1.8} />}
          </button>
        )}

        {expandedOthers && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {secondaryModes.map(mode => {
              const meta = PERMISSION_MODE_META[mode];
              const active = value === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  data-testid={`mode-option:${mode}`}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 10,
                    minHeight: 54,
                    padding: "10px 12px",
                    borderRadius: 12,
                    border: `1px solid ${active ? "var(--border)" : "var(--hairline)"}`,
                    background: active ? "var(--fill-weak)" : "var(--surface)",
                    textAlign: "left",
                  }}
                  onClick={() => pickMode(mode)}
                >
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>{meta.label}</div>
                    <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>{meta.description}</div>
                  </div>
                  {active && <Check size={16} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0, marginTop: 2 }} />}
                </button>
              );
            })}
          </div>
        )}
        </>
        )}
      </div>

      {confirmingFullAccess && (
        <div
          style={{
            padding: 12,
            borderRadius: 12,
            background: "var(--warning-bg)",
            border: "1px solid var(--warning-border)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--warning-fg)", fontWeight: 600, fontSize: 13 }}>
            <AlertTriangle size={16} strokeWidth={1.8} />
            <span>确认提高到「完全访问」？</span>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, color: "var(--body)" }}>
            Bosun 不会静默提权。开启后，该线程内的命令和文件修改将由目标机器运行时直接执行，不再逐条弹出审批卡。
          </p>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirmingFullAccess(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => {
                setConfirmingFullAccess(false);
                onSelect("full_access");
                onClose();
              }}
            >
              确认开启
            </button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

export function ChoiceSheet<T extends string>({
  open,
  title,
  choices,
  selected,
  onSelect,
  onClose,
  testId,
}: {
  open: boolean;
  title: string;
  choices: readonly { id: T; label: string; subtitle?: string | undefined }[];
  selected: T;
  onSelect: (id: T) => void;
  onClose: () => void;
  testId?: string;
}) {
  return (
    <BottomSheet open={open} title={title} onClose={onClose} {...(testId ? { testId } : {})}>
      <div style={{ display: "flex", flexDirection: "column" }}>
        {choices.map(choice => {
          const active = choice.id === selected;
          return (
            <button
              key={choice.id}
              type="button"
              data-testid={testId ? `${testId}:${choice.id}` : undefined}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                minHeight: 48,
                padding: "10px 8px",
                borderBottom: "1px solid var(--hairline)",
                textAlign: "left",
                background: active ? "var(--fill-weak)" : "transparent",
              }}
              onClick={() => {
                onSelect(choice.id);
                onClose();
              }}
            >
              <div>
                <div style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>{choice.label}</div>
                {choice.subtitle && (
                  <div style={{ fontSize: 12, color: "var(--description)" }}>{choice.subtitle}</div>
                )}
              </div>
              {active && <Check size={16} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0 }} />}
            </button>
          );
        })}
      </div>
    </BottomSheet>
  );
}
