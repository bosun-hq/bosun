import React from "react";
import {
  FileText,
  Pencil,
  Shield,
  Sparkles,
  StopCircle,
  Terminal,
  X,
} from "lucide-react";
import {
  splitHighlightSegments,
  type FileMenuEntry,
  type FilteredCommand,
  type LocalCommandId,
  type MatchRange,
  type MentionToken,
} from "@bosun/client-core";

function HighlightText({
  text,
  ranges,
  mono,
  dim,
}: {
  text: string;
  ranges: readonly MatchRange[];
  mono?: boolean;
  dim?: boolean;
}) {
  const segs = splitHighlightSegments(text, ranges);
  return (
    <span
      className={mono ? "mono truncate" : "truncate"}
      style={{
        fontSize: mono ? 12.5 : 13.5,
        color: dim ? "var(--helper)" : "var(--subtitle)",
      }}
    >
      {segs.map((seg, i) => (
        <span
          key={i}
          style={
            seg.match
              ? { fontWeight: 600, color: "var(--title)" }
              : { color: dim ? "var(--helper)" : "var(--body)" }
          }
        >
          {seg.text}
        </span>
      ))}
    </span>
  );
}

function CommandIcon({ id, active, disabled }: { id: LocalCommandId; active: boolean; disabled: boolean }) {
  const color = disabled ? "var(--helper)" : active ? "var(--title)" : "var(--subtitle)";
  switch (id) {
    case "model":
      return <Sparkles size={15} strokeWidth={1.8} style={{ color }} />;
    case "mode":
      return <Shield size={15} strokeWidth={1.8} style={{ color }} />;
    case "new":
      return <Pencil size={15} strokeWidth={1.8} style={{ color }} />;
    case "stop":
      return <StopCircle size={15} strokeWidth={1.8} style={{ color }} />;
    case "terminal":
      return <Terminal size={15} strokeWidth={1.8} style={{ color }} />;
  }
}

export function ComposerMentionChips({
  mentions,
  onRemove,
}: {
  mentions: readonly MentionToken[];
  onRemove: (token: MentionToken) => void;
}) {
  if (mentions.length === 0) return null;
  return (
    <div
      data-testid="composer-menu-mentions"
      style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "6px 12px 2px" }}
    >
      {mentions.map(t => (
        <span
          key={`${t.start}:${t.path}`}
          data-testid={`composer-mention:${t.path}`}
          className="bosun-mention-chip"
        >
          <FileText size={12} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
          <span className="mono truncate" style={{ maxWidth: 220, fontSize: 12, color: "var(--title)" }}>
            @{t.path}
          </span>
          <button
            type="button"
            aria-label={`移除 @${t.path}`}
            onClick={() => onRemove(t)}
            style={{ display: "inline-flex", padding: 2, color: "var(--description)" }}
          >
            <X size={11} strokeWidth={2} />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * Exact port of `apps/client/src/ui/ComposerMenu.tsx` popup for `/` local commands and `@` file mentions.
 */
export function ComposerMenuPopup({
  mode,
  commands,
  files,
  highlightIndex,
  query,
  onHover,
  onSelectCommand,
  onSelectFile,
}: {
  mode: "command" | "file" | null;
  commands: readonly FilteredCommand[];
  files: readonly FileMenuEntry[];
  highlightIndex: number;
  query: string;
  onHover: (idx: number) => void;
  onSelectCommand: (entry: FilteredCommand) => void;
  onSelectFile: (entry: FileMenuEntry) => void;
}) {
  if (!mode) return null;
  if (mode === "command" && commands.length === 0) return null;

  return (
    <div
      role="menu"
      data-testid="composer-menu"
      aria-label={mode === "file" ? "引用文件" : "本地命令"}
      className="bosun-composer-menu"
      onMouseDown={e => e.preventDefault()}
    >
      {mode === "command" ? (
        <div className="bosun-composer-menu__list" data-testid="composer-menu-list">
          {commands.map((entry, idx) => {
            const disabled = Boolean(entry.command.disabled);
            const active = highlightIndex === idx && !disabled;
            return (
              <button
                key={entry.command.id}
                type="button"
                role="menuitem"
                disabled={disabled}
                data-testid={`composer-menu-cmd:${entry.command.id}`}
                className={`bosun-composer-menu__row${active ? " bosun-composer-menu__row--active" : ""}`}
                onMouseEnter={() => { if (!disabled) onHover(idx); }}
                onClick={() => onSelectCommand(entry)}
              >
                <span className="bosun-composer-menu__icon">
                  <CommandIcon id={entry.command.id} active={active} disabled={disabled} />
                </span>
                <span className="bosun-composer-menu__cmd-line">
                  <HighlightText text={entry.command.command} ranges={entry.ranges} mono dim={disabled} />
                  <span className="truncate" style={{ fontSize: 12, color: "var(--description)" }}>
                    {entry.command.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : files.length === 0 ? (
        <div data-testid="composer-menu-empty" style={{ padding: "8px 10px", fontSize: 12.5, color: "var(--description)" }}>
          {query ? "没有匹配的文件" : "当前线程暂无可引用的文件"}
        </div>
      ) : (
        <div className="bosun-composer-menu__list" data-testid="composer-menu-list">
          {files.map((item, idx) => {
            const active = highlightIndex === idx;
            return (
              <button
                key={item.path}
                type="button"
                role="menuitem"
                data-testid={`composer-menu-file:${item.path}`}
                className={`bosun-composer-menu__row${active ? " bosun-composer-menu__row--active" : ""}`}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelectFile(item)}
              >
                <span className="bosun-composer-menu__icon">
                  <FileText size={14} strokeWidth={1.8} style={{ color: active ? "var(--title)" : "var(--description)" }} />
                </span>
                <span style={{ minWidth: 0, flex: 1, textAlign: "left" }}>
                  <HighlightText text={item.path} ranges={item.ranges} mono />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
