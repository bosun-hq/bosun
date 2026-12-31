import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  groupMembers, pickerFound, pickerOptions, pickerRows, projectInitials, projectUses, toneIndex,
  type BosunDataSource, type GroupRow, type Machine, type MachineId, type PickerEntry, type PickerFound, type PickerOption, type PickerRow, type SingleRow,
} from "@bosun/client-core";
import { composes } from "./composing.ts";
import { isApple, isShortcut, shortcutHint } from "../state/shortcuts.ts";
import { directoryError } from "./FolderPicker.tsx";
import { Icon } from "./Icon.tsx";
import { ActionButton, Button } from "./kit.tsx";
import { BottomSheet, SegmentedControl } from "./Primitives.tsx";
import "../styles/new-thread.css";

export interface ProjectPickerProps {
  source: BosunDataSource;
  /** The machines to pick from, with the projects that can be picked. */
  machines: readonly Machine[];
  /** What the new thread has now. */
  selected: { machineId: MachineId; projectId?: string | undefined } | null;
  /** Offers to start without a project. */
  onPickNone?: ((machineId: MachineId | null) => void) | undefined;
  onPick: (machineId: MachineId, projectId: string) => void;
  /** Opens the dialog that adds a directory or clones a repository. */
  onAdd?: ((machineId: MachineId | undefined) => void) | undefined;
  onClose: () => void;
}

/** The square in front of a project: its initials, or an empty outline for no project. */
export function ProjectTile({ name }: { name?: string }) {
  return name
    ? <span className={`project-tile project-tile--${toneIndex(name)}`} aria-hidden="true">{projectInitials(name)}</span>
    : <span className="project-tile project-tile--none" aria-hidden="true" />;
}

const Hint = ({ keys, label }: { keys: string; label: string }) => <span className="project-picker__hint"><kbd>{keys}</kbd>{label}</span>;

function Palette({ source, machines, selected, onPickNone, onPick, onAdd, onClose, sheet }: ProjectPickerProps & { sheet: boolean }) {
  const [query, setQuery] = useState("");
  const [machineId, setMachineId] = useState<MachineId | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; text: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);

  const threads = source.threads();
  const uses = useMemo(() => projectUses(threads), [threads]);
  const filter = { query, machineId };
  const rows = useMemo(() => pickerRows(machines, uses, { query, machineId }), [machines, uses, query, machineId]);
  const found = source.addDiscovered && onAdd ? pickerFound(machines, filter) : [];
  // Machines tell the paths of folders they found, but not of the projects they have.
  const paths = machines.some(machine => machine.projects.some(project => project.path) || (onAdd && machine.discovered?.length));
  const searching = query.trim() !== "";
  const none = Boolean(onPickNone) && !searching && (!machineId || Boolean(machines.find(machine => machine.id === machineId)?.supportsScratch));
  const options = pickerOptions(rows, expanded, none, found);

  const [current, setCurrent] = useState<string | null>(() => {
    const has = (entry: PickerEntry) => entry.machine.id === selected?.machineId && entry.project.id === selected.projectId;
    if (selected && !selected.projectId && none) return "none";
    return (rows.find(row => (row.kind === "single" ? has(row.entry) : row.entries.some(has))) ?? rows[0])?.key ?? null;
  });
  const at = Math.max(0, options.findIndex(option => option.key === current));
  const active = options[at];

  useEffect(() => {
    list.current?.querySelector('[data-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active?.key]);

  const add = async ({ machine, found, key }: PickerFound) => {
    if (adding) return;
    setAdding(key);
    setFailed(null);
    try {
      onPick(machine.id, await source.addDiscovered!(machine.id, found.candidate));
      onClose();
    } catch (reason) {
      setFailed({ key, text: directoryError(reason, "添加失败，请重试。") });
      setAdding(null);
    }
  };

  const activate = (option: PickerOption | undefined) => {
    if (!option) return;
    setCurrent(option.key);
    const pick = ({ machine, project }: PickerEntry) => {
      onPick(machine.id, project.id);
      onClose();
    };
    switch (option.kind) {
      case "none":
        onPickNone!(machineId);
        return onClose();
      case "found": return void add(option.item);
      case "member": return pick(option.entry);
      case "row": {
        if (option.row.kind === "single") return pick(option.row.entry);
        const opened = new Set(expanded);
        if (!opened.delete(option.key)) opened.add(option.key);
        setExpanded(opened);
        const first = pickerOptions([option.row], opened, false, [])[1];
        if (first) setCurrent(first.key);
      }
    }
  };

  const filterMachine = (id: MachineId | null) => {
    setMachineId(id);
    setCurrent(null);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (composes(event)) return;
    const number = (isApple() ? event.metaKey : event.ctrlKey) && /^[1-9]$/.test(event.key) ? Number(event.key) : 0;
    const row = number ? options.find(option => option.kind === "row" && option.row.shortcut === number) : undefined;
    const handled = (run: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    };
    if (row) handled(() => activate(row));
    else if (none && isShortcut(event.nativeEvent, "scratch")) handled(() => activate(options[0]));
    else if (event.key === "Escape") handled(onClose);
    else if (sheet) return;
    else if (event.key === "ArrowDown") handled(() => setCurrent(options[(at + 1) % options.length]?.key ?? null));
    else if (event.key === "ArrowUp") handled(() => setCurrent(options.at(at - 1)?.key ?? null));
    else if (event.key === "Tab" && machines.length > 1) handled(() => {
      const ids = [null, ...machines.map(machine => machine.id)];
      filterMachine(ids[(ids.indexOf(machineId) + (event.shiftKey ? ids.length - 1 : 1)) % ids.length]!);
    });
    else if (event.key === "Enter" && (event.target as HTMLElement).tagName !== "BUTTON") handled(() => activate(active));
  };

  const line = (option: PickerOption, label: string, children: React.ReactNode, { offline = false, small = false, testId = `project:${option.key}` } = {}) => (
    <ActionButton
      key={option.key}
      type="button"
      data-testid={testId}
      data-current={option.key === active?.key}
      aria-label={label}
      className={`project-picker__row${small ? " project-picker__row--small" : ""}`}
      style={offline ? { opacity: 0.5 } : undefined}
      disabled={option.kind === "found" && adding !== null}
      tabIndex={sheet ? 0 : -1}
      onMouseMove={() => { if (option.key !== current) setCurrent(option.key); }}
      onClick={() => activate(option)}
    >
      {children}
    </ActionButton>
  );
  const number = (row: PickerRow) => !sheet && row.shortcut && <kbd className="project-picker__number">{isApple() ? "⌘" : "^"}{row.shortcut}</kbd>;

  const singleRow = (row: SingleRow) => {
    const { machine, project } = row.entry;
    return line({ kind: "row", key: row.key, row }, `${row.name}，${machine.name}${machine.online ? "" : "，离线"}`, <>
      <ProjectTile name={project.name} />
      <span className="project-picker__name" title={[project.path, machine.online ? "" : `离线，最后在线 ${machine.lastSeen}`].filter(Boolean).join(" · ")}>
        <strong>{row.name}</strong>
        <small>{machine.name}{machine.online ? "" : " · 离线"}</small>
      </span>
      {number(row)}
    </>, { offline: !machine.online });
  };

  const groupRow = (row: GroupRow) => {
    const names = [...new Set(row.entries.map(entry => entry.machine.name))];
    const open = expanded.has(row.key);
    return (
      <div key={row.key}>
        {line({ kind: "row", key: row.key, row }, `${row.name}，${names.length} 台机器`, <>
          <ProjectTile name={row.name} />
          <span className="project-picker__name"><strong>{row.name}</strong><small>{names.join(" · ")}</small></span>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={14} color="var(--description)" />
          {number(row)}
        </>)}
        {open && (
          <div className="project-picker__members">
            {groupMembers(row).map(entry => line(
              { kind: "member", key: `${row.key}@${entry.machine.id}/${entry.project.id}`, row, entry },
              `${entry.name}，${entry.machine.name}${entry.machine.online ? "" : "，离线"}`,
              <>
                <i className={`project-picker__dot${entry.machine.online ? " project-picker__dot--on" : ""}`} />
                <strong className={`truncate${entry.machine.online ? "" : " project-picker__away"}`}>{entry.machine.name}</strong>
              </>,
              { small: true, testId: `member:${entry.machine.id}/${entry.project.id}` },
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="project-picker" data-testid="project-picker" onKeyDown={onKeyDown}>
      <label className="project-picker__search">
        <Icon name="search" size={16} color="var(--helper)" />
        <input
          data-testid="project-search"
          aria-label="搜索项目"
          placeholder={`搜索项目、${paths ? "路径" : "仓库"}或机器`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={!sheet}
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setCurrent(null);
          }}
        />
      </label>
      {machines.length > 1 ? (
        <div className="project-picker__machines">
          <SegmentedControl
            role="radiogroup"
            label="机器"
            size="sm"
            scrollable
            testId="machine-filter"
            value={machineId ?? "all"}
            onChange={id => filterMachine(id === "all" ? null : id)}
            items={[{ id: "all", label: "全部机器", testId: "machine-filter:all" }, ...machines.map(machine => ({ id: machine.id, label: machine.name, testId: `machine-filter:${machine.id}` }))]}
          />
        </div>
      ) : <div style={{ height: 8 }} />}

      <div ref={list} className="project-picker__list" role="group" aria-label="项目">
        {(rows.length > 0 || none) && <h3>项目</h3>}
        {none && line({ kind: "none", key: "none" }, "无项目", <>
          <ProjectTile />
          <strong className="project-picker__none">无项目</strong>
          {!sheet && <kbd className="project-picker__chord">{shortcutHint("scratch")}</kbd>}
        </>)}
        {rows.map(row => (row.kind === "single" ? singleRow(row) : groupRow(row)))}
        {rows.length === 0 && found.length === 0 && (searching
          ? <div className="project-picker__empty" data-testid="project-empty"><p>没有匹配的项目</p><Button label="清除搜索" variant="tertiary" onClick={() => setQuery("")} /></div>
          : <p className="project-picker__empty">{machineId ? "这台机器上没有项目" : "还没有项目"}</p>)}
        {found.length > 0 && <h3 className="project-picker__found">发现的项目</h3>}
        {found.map(item => {
          const error = failed?.key === item.key ? failed.text : null;
          return line({ kind: "found", key: item.key, item }, `添加 ${item.found.name}，${error ?? item.machine.name}`, <>
            <ProjectTile name={item.found.name} />
            <span className="project-picker__name" title={item.found.path}>
              <strong>{item.found.name}</strong>
              <small {...(error ? { role: "alert", style: { color: "var(--danger)" } } : {})}>{error ?? item.machine.name}</small>
            </span>
            <span className="project-picker__add" aria-busy={adding === item.key || undefined}>{adding === item.key ? "添加中" : "添加"}</span>
          </>);
        })}
      </div>

      {(!sheet || onAdd) && (
        <div className="project-picker__foot">
          {!sheet && <><Hint keys="↑↓" label="移动" /><Hint keys="Enter" label="选择" />{machines.length > 1 && <Hint keys="Tab" label="切换机器" />}<Hint keys="Esc" label="关闭" /></>}
          <span style={{ flex: 1 }} />
          {onAdd && (
            <Button testId="add-project-open" label="添加项目" variant="tertiary" compact leading={<Icon name="plus" size={14} />} disabled={adding !== null}
              onClick={() => {
                onClose();
                onAdd(machineId ?? undefined);
              }} />
          )}
        </div>
      )}
    </div>
  );
}

/** Where a new thread works: a dialog on the desktop, a sheet on a phone. */
export function ProjectPicker({ desktop, ...props }: ProjectPickerProps & { desktop: boolean }) {
  const { onClose } = props;
  const opener = useRef(document.activeElement);
  useEffect(() => {
    const back = opener.current;
    return () => { if (back instanceof HTMLElement && back.isConnected) back.focus(); };
  }, []);
  if (!desktop) {
    return (
      <BottomSheet open title="选择项目" testId="project-sheet" onClose={onClose}>
        <Palette {...props} sheet />
      </BottomSheet>
    );
  }
  return (
    <div className="bosun-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="选择项目" className="project-picker-dialog">
        <Palette {...props} sheet={false} />
      </div>
    </div>
  );
}
