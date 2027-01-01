import React, { useEffect, useRef } from "react";
import {
  splitHighlightSegments,
  type FileMenuEntry,
  type FileMenuListing,
  type FilteredCommand,
  type LocalCommandIcon,
  type MatchRange,
  type MentionToken,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import type { useProjectFiles } from "./useProjectFiles.ts";
import { Waiting } from "./kit.tsx";

const COMMAND_ICON: Record<LocalCommandIcon, string> = {
  asterisk: "asterisk",
  shield: "shield",
  edit: "edit",
  stopCircle: "stop-circle",
  terminal: "terminal",
  server: "server",
};

function HighlightText({ text, ranges, dim = false }: { text: string; ranges: readonly MatchRange[]; dim?: boolean }) {
  return (
    <span className={`bosun-composer-menu__name${dim ? " bosun-composer-menu__name--dim" : ""}`}>
      {splitHighlightSegments(text, ranges).map((segment, i) =>
        segment.match ? <b key={i}>{segment.text}</b> : <React.Fragment key={i}>{segment.text}</React.Fragment>,
      )}
    </span>
  );
}

export function ComposerMentionChips({ mentions, onRemove }: { mentions: readonly MentionToken[]; onRemove: (token: MentionToken) => void }) {
  if (mentions.length === 0) return null;
  return (
    <div data-testid="composer-menu-mentions" className="bosun-composer-chips">
      {mentions.map(t => (
        <span key={`${t.start}:${t.path}`} data-testid={`composer-mention:${t.path}`} className="bosun-chip">
          <Icon name="file" size={12} color="var(--description)" />
          <span className="bosun-chip__path">@{t.path}</span>
          <button type="button" className="bosun-chip__remove" aria-label={`移除 @${t.path}`} onClick={() => onRemove(t)}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

/** One row of the menu. The highlighted one stays in view while the arrow keys move it. */
function MenuRow({ active, children, onHover, ...button }: {
  active: boolean;
  onHover: () => void;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <button
      ref={ref}
      type="button"
      role="menuitem"
      className={`bosun-composer-menu__row${active ? " bosun-composer-menu__row--active" : ""}`}
      onMouseEnter={() => { if (!button.disabled) onHover(); }}
      {...button}
    >
      {children}
    </button>
  );
}

function ErrorLine({ testId, message, onRetry }: { testId: string; message: string; onRetry: (() => void) | undefined }) {
  return (
    <div data-testid={testId} className="bosun-composer-menu__error">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="btn btn--secondary btn--compact" data-testid={`${testId}-retry`} onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

function FileMenu({ files, listing, query, highlightIndex, onHover, onSelect, onUp }: {
  files: ReturnType<typeof useProjectFiles>;
  listing: FileMenuListing;
  query: string;
  highlightIndex: number;
  onHover: (idx: number) => void;
  onSelect: (entry: FileMenuEntry) => void;
  onUp: () => void;
}) {
  const { directory, items } = listing;
  const subtree = directory && files.subtree?.dir === directory ? files.subtree : undefined;
  return (
    <>
      {directory && (
        <div className="bosun-composer-menu__path">
          <button type="button" data-testid="composer-menu-dir-up" aria-label="返回上一级目录" onClick={onUp}>
            <Icon name="chevron-left" size={13} />
            上级
          </button>
          <span data-testid="composer-menu-dir-path">{directory}/</span>
        </div>
      )}
      {files.status === "loading" && files.waited && (
        <div data-testid="composer-menu-loading" className="bosun-composer-menu__loading">
          <i /><i /><i />
          <span>{files.waited === "slow" ? "仍在等待机器返回文件列表…" : "正在读取文件…"}</span>
        </div>
      )}
      {files.status === "error" && files.error && (
        <ErrorLine testId="composer-menu-error" message={files.error.message} onRetry={files.error.retryable ? files.retry : undefined} />
      )}
      {subtree && !subtree.error && (
        <div data-testid="composer-menu-subtree-loading" className="bosun-composer-menu__note"><Waiting>正在读取目录…</Waiting></div>
      )}
      {subtree?.error && (
        <ErrorLine
          testId="composer-menu-subtree-error"
          message={subtree.error.message}
          onRetry={subtree.error.retryable ? () => files.retryDirectory(directory) : undefined}
        />
      )}
      {files.status === "loaded" && items.length === 0 && !listing.needsSubtreeFetch && (
        <div data-testid="composer-menu-empty" className="bosun-composer-menu__note">
          {query ? "没有匹配的文件" : "项目目录中没有可引用的文件"}
        </div>
      )}
      {items.length > 0 && (
        <div className="bosun-composer-menu__list" data-testid="composer-menu-list">
          {items.map((item, idx) => {
            const isDirectory = item.kind === "directory";
            const shown = isDirectory ? `${item.path}/` : item.path;
            const active = highlightIndex === idx;
            return (
              <MenuRow
                key={`${item.kind}:${item.path}`}
                active={active}
                data-testid={`composer-menu-file:${item.path}`}
                aria-label={`${isDirectory ? "目录" : "文件"} ${shown}${item.recent ? "，最近引用" : ""}`}
                onHover={() => onHover(idx)}
                onClick={() => onSelect(item)}
              >
                <span className="bosun-composer-menu__icon">
                  <Icon name={isDirectory ? "folder" : "file"} size={15} color={active ? "var(--title)" : "var(--description)"} />
                </span>
                <HighlightText text={shown} ranges={item.ranges} />
                {item.recent && <span className="bosun-composer-menu__recent">最近</span>}
                {isDirectory && <Icon name="chevron-right" size={13} color="var(--description)" />}
              </MenuRow>
            );
          })}
        </div>
      )}
    </>
  );
}

/** The menu of `/` commands and `@` files, above the line that is being typed. */
export function ComposerMenuPopup({ mode, commands, files, listing, highlightIndex, query, position, onHover, onSelectCommand, onSelectFile, onUp }: {
  mode: "command" | "file" | null;
  commands: readonly FilteredCommand[];
  files: ReturnType<typeof useProjectFiles>;
  listing: FileMenuListing;
  highlightIndex: number;
  query: string;
  position: React.CSSProperties;
  onHover: (idx: number) => void;
  onSelectCommand: (entry: FilteredCommand) => void;
  onSelectFile: (entry: FileMenuEntry) => void;
  onUp: () => void;
}) {
  if (!mode) return null;
  return (
    <div
      role="menu"
      data-testid="composer-menu"
      aria-label={mode === "file" ? "引用文件" : "本地命令"}
      className="bosun-composer-menu"
      style={position}
      onMouseDown={e => e.preventDefault()}
    >
      {mode === "command" ? (
        <div className="bosun-composer-menu__list" data-testid="composer-menu-list">
          {commands.map((entry, idx) => {
            const disabled = Boolean(entry.command.disabled);
            const active = highlightIndex === idx && !disabled;
            return (
              <MenuRow
                key={entry.command.id}
                active={active}
                disabled={disabled}
                data-testid={`composer-menu-cmd:${entry.command.id}`}
                onHover={() => onHover(idx)}
                onClick={() => onSelectCommand(entry)}
              >
                <span className="bosun-composer-menu__icon">
                  <Icon name={COMMAND_ICON[entry.command.icon]} color={disabled ? "var(--helper)" : active ? "var(--title)" : "var(--subtitle)"} />
                </span>
                <HighlightText text={entry.command.command} ranges={entry.ranges} dim={disabled} />
                <span className="bosun-composer-menu__description">{entry.command.description}</span>
              </MenuRow>
            );
          })}
        </div>
      ) : (
        <FileMenu {...{ files, listing, query, highlightIndex, onHover, onUp }} onSelect={onSelectFile} />
      )}
    </div>
  );
}
