import React, { useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Cpu } from "lucide-react";
import {
  buildModelChoice,
  PERMISSION_MODE_META,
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
