import React, { useEffect, useRef, useState } from "react";
import { dispatchMachineDetail, firstEnabledIndex, nextEnabledIndex, type DispatchChoice, type DispatchMachine } from "@bosun/client-core";
import { Icon } from "./Icon.tsx";

/** Leaves the model to the machine that runs the task. */
const DEFAULT_MODEL = "";

interface Row { id: string; testId: string; name: string; reason: string | undefined; detail?: string | undefined }

const EMPTY = { machine: "这个账号里没有另一台机器。", runtime: "这台机器没有报告运行器。", model: "", project: "这台机器没有已登记的项目。" };
const ICON = { machine: "server", runtime: "terminal-prompt", model: "settings", project: "folder" };

/**
 * Picks a machine, one of its agents, a model of it and one of its projects. The text field keeps the focus, so it hands its keys to `onKey`.
 */
export function useDispatchPicker(targets: readonly DispatchMachine[], onPick: (choice: DispatchChoice) => void) {
  const [picked, setPicked] = useState<{ machine?: string; runtime?: string; model?: string }>();
  const [highlight, setHighlight] = useState(0);
  // Read again on each render: a machine that goes away while this is open is greyed in place.
  const machine = targets.find(target => target.id === picked?.machine);
  const runtime = machine?.runtimes.find(row => row.id === picked?.runtime);
  const step: keyof typeof EMPTY = !picked?.machine ? "machine" : !picked.runtime ? "runtime"
    : runtime?.models.length && picked.model === undefined ? "model" : "project";
  const rows: Row[] = step === "machine"
    ? targets.map(target => ({
        id: target.id, testId: `dispatch-machine:${target.id}`, name: target.name, reason: target.disabledReason, detail: dispatchMachineDetail(target),
      }))
    : step === "runtime"
      ? machine?.runtimes.map(row => ({
          id: row.id, testId: `dispatch-runtime:${row.id}`, name: row.name, reason: machine.disabledReason ?? row.disabledReason, detail: row.note,
        })) ?? []
      : step === "model"
        ? [
            { id: DEFAULT_MODEL, testId: "dispatch-model:default", name: "默认模型", reason: machine?.disabledReason ?? runtime?.disabledReason, detail: runtime?.models.find(row => row.default)?.name },
            ...runtime!.models.map(row => ({
              id: row.id, testId: `dispatch-model:${row.id}`, name: row.name, reason: machine?.disabledReason ?? runtime?.disabledReason,
            })),
          ]
      : machine?.projects.map(row => ({
          id: row.id, testId: `dispatch-project:${row.id}`, name: row.name, reason: machine.disabledReason ?? runtime?.disabledReason ?? row.disabledReason,
        })) ?? [];
  const items = rows.map(row => ({ disabled: row.reason !== undefined }));
  const first = firstEnabledIndex(items);
  useEffect(() => setHighlight(first), [step, first]);

  const close = () => setPicked(undefined);
  const model = runtime?.models.find(row => row.id === picked?.model);
  const back = () => setPicked(step === "runtime" ? {}
    : step === "project" && runtime?.models.length ? { machine: picked!.machine!, runtime: picked!.runtime! }
    : { machine: picked!.machine! });
  const accept = (row: Row | undefined) => {
    if (!row || row.reason !== undefined) return;
    if (step === "machine") setPicked({ machine: row.id });
    else if (step === "runtime") setPicked({ machine: picked!.machine!, runtime: row.id });
    else if (step === "model") setPicked({ machine: picked!.machine!, runtime: picked!.runtime!, model: row.id });
    else if (machine && runtime) {
      close();
      onPick({ machine, runtime, model, project: machine.projects.find(project => project.id === row.id)! });
    }
  };

  return {
    isOpen: picked !== undefined,
    open: () => setPicked({}),
    close, back, accept, step, rows, highlight, setHighlight,
    crumb: step === "machine" ? "" : [machine?.name, runtime?.name, step === "project" && model?.name].filter(Boolean).join(" · "),
    /** Whether the key was for the menu. */
    onKey: (event: React.KeyboardEvent): boolean => {
      if (!picked) return false;
      switch (event.key) {
        case "ArrowUp":
        case "ArrowDown":
          setHighlight(at => Math.max(0, nextEnabledIndex(items, at, event.key === "ArrowDown" ? 1 : -1)));
          break;
        case "Enter":
        case "Tab": accept(rows[highlight]); break;
        case "ArrowRight": if (step !== "project") accept(rows[highlight]); break;
        case "ArrowLeft": if (step !== "machine") back(); break;
        case "Escape": close(); break;
        default: return false;
      }
      event.preventDefault();
      return true;
    },
  };
}

function DispatchMenuRow({ row, icon, active, more, onHover, onPick }: {
  row: Row; icon: string; active: boolean; more: boolean; onHover: () => void; onPick: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const disabled = row.reason !== undefined;
  const line = row.reason ?? row.detail;
  return (
    <button ref={ref} type="button" role="menuitem" disabled={disabled} data-testid={row.testId} data-active={active || undefined} className="dispatch-row"
      onMouseEnter={disabled ? undefined : onHover} onClick={onPick}>
      <Icon name={icon} size={16} color={disabled ? "var(--helper)" : active ? "var(--title)" : "var(--subtitle)"} />
      <span>
        <span className="truncate">{row.name}</span>
        {line && <small className="truncate" title={line}>{line}</small>}
      </span>
      {more && !disabled && <Icon name="chevron-right" size={14} color="var(--description)" />}
    </button>
  );
}

export function DispatchMenu({ picker, width }: { picker: ReturnType<typeof useDispatchPicker>; width: number | undefined }) {
  const { isOpen, close, step, rows, highlight, crumb } = picker;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isOpen) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(); };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [isOpen]);
  if (!isOpen) return null;
  return (
    <div ref={root} role="menu" aria-label="派给另一台机器" data-testid="dispatch-menu" className="bosun-composer-menu dispatch-menu"
      style={{ width: Math.max(240, Math.min(380, width || 340)) }} onMouseDown={event => event.preventDefault()}>
      {step === "machine" ? <p className="dispatch-menu__title">派给另一台机器</p> : (
        <div className="bosun-composer-menu__path dispatch-menu__path">
          <button type="button" data-testid="dispatch-back" aria-label="返回上一步" onClick={picker.back}>
            <Icon name="chevron-left" size={13} />
            上级
          </button>
          <span data-testid="dispatch-crumb">{crumb}</span>
        </div>
      )}
      {rows.length === 0 ? <p className="dispatch-menu__empty" data-testid="dispatch-empty">{EMPTY[step]}</p> : (
        <div className="bosun-composer-menu__list dispatch-menu__list" data-testid="dispatch-list">
          {rows.map((row, index) => (
            <DispatchMenuRow key={row.id} row={row} icon={ICON[step]} active={index === highlight && row.reason === undefined} more={step !== "project"}
              onHover={() => picker.setHighlight(index)} onPick={() => picker.accept(row)} />
          ))}
        </div>
      )}
      {step === "project" && <p className="dispatch-menu__foot">选定后写进输入框，由你检查后发送。</p>}
    </div>
  );
}
