import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, CornerLeftUp, Folder, Search } from "lucide-react";
import { composes } from "./composing.ts";
import { isApple } from "../state/shortcuts.ts";
import type { BosunDataSource, MachineId, ProjectFolders } from "@bosun/client-core";
import { Waiting } from "./kit.tsx";

interface Level {
  name: string;
  pages: ProjectFolders[];
}

const codeOf = (error: unknown): string => (error as { code?: string } | null)?.code ?? "";

const ERROR_TEXT: Readonly<Record<string, string>> = {
  not_readable: "这台机器不允许访问这个文件夹。",
  busy: "这台机器正在处理别的请求，请稍后重试。",
  offline: "连接断开了，恢复后重试。",
  disconnected: "连接断开了，恢复后重试。",
  timeout: "这台机器没有回应，请重试。",
  exists: "这个位置已经有同名的文件夹，请换一个名称。",
  invalid_name: "这个名称不能用作文件夹名。",
  invalid_remote: "只支持 https 和 ssh 地址。",
  remote_credentials: "地址里不能带用户名、密码或令牌。",
  auth_required: "这台机器没有访问这个仓库的权限。可以换成 SSH 地址，或者先在那台机器上登录 Git。",
  host_key_unverified: "这台机器还没有信任这个 SSH 主机，请先在那台机器上连接一次。",
  remote_not_found: "找不到这个仓库，请检查地址。",
  remote_unavailable: "这台机器连不上这个仓库。请检查网络；如果地址里是 SSH 别名，它要写在那台机器的 ~/.ssh/config 里。",
  unknown_candidate: "这个目录已经变化，请重新选择。",
  unsupported: "这台机器暂时不支持这个操作。",
};

/** What this computer says about a folder that was picked in the system's chooser. */
const CHOOSER_ERROR_TEXT: Readonly<Record<string, string>> = {
  not_absolute: "选中的位置不是有效的文件夹。",
  not_found: "这个文件夹已不存在或被替换，请重新选择。",
  not_directory: "选中的不是文件夹。",
  not_readable: "Bosun 无法读取这个文件夹，或它不能作为项目。",
  busy: "文件夹检查正忙，请稍后重试。",
  inside_bosun_home: "项目不能与 Bosun 的状态目录重叠。",
  too_broad: "根目录和主目录不能作为项目。",
  unsupported: "这台电脑打不开系统的文件夹选择窗口，请在下面的列表里选择。",
};

export const chooserError = (error: unknown): string =>
  CHOOSER_ERROR_TEXT[codeOf(error)] ?? "没能确认是否已添加。请稍后在项目列表里查看，或重试。";

export function directoryError(error: unknown, fallback: string): string {
  return ERROR_TEXT[codeOf(error)] ?? fallback;
}

/** Walks a machine's folders. The machine names each page by a handle that expires, so the names are kept to walk back. */
export function useFolders(source: BosunDataSource, machineId: MachineId | undefined) {
  const [levels, setLevels] = useState<Level[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Narrows the open folder to matching names. */
  const [query, setQuery] = useState("");
  const request = useRef(0);
  const retry = useRef<() => void>(() => {});

  const walk = useCallback(
    async (names: readonly string[]): Promise<Level[]> => {
      const walked: Level[] = [{ name: "", pages: [await source.browseFolders!(machineId!)] }];
      for (const name of names) {
        const { pages } = walked.at(-1)!;
        for (;;) {
          const page = pages.at(-1)!;
          const child = page.names.indexOf(name);
          if (child >= 0) {
            walked.push({ name, pages: [await source.browseFolders!(machineId!, { folder: page.folder, child })] });
            break;
          }
          if (!page.more) return walked;
          pages.push(await source.browseFolders!(machineId!, { folder: page.folder, next: true }));
        }
      }
      return walked;
    },
    [source, machineId],
  );

  /** Runs one read. A later read replaces it, and an expired page is opened again by its names. */
  const load = useCallback(
    async (read: () => Promise<Level[]>, names: readonly string[], depth = 0) => {
      const current = ++request.current;
      retry.current = () => void load(() => walk(names), names, depth);
      setLoading(true);
      setError(null);
      try {
        const next = await read().catch(reason => {
          if (codeOf(reason) !== "unknown_candidate") throw reason;
          return walk(names);
        });
        if (current !== request.current) return;
        setLevels(next);
        if (next.length !== depth) setQuery("");
      } catch (reason) {
        if (current === request.current) setError(directoryError(reason, "暂时读不到这台机器上的文件夹，请重试。"));
      } finally {
        if (current === request.current) setLoading(false);
      }
    },
    [walk],
  );

  useEffect(() => {
    setLevels([]);
    setError(null);
    setQuery("");
    if (machineId && source.browseFolders) void load(() => walk([]), []);
    return () => {
      request.current++;
    };
  }, [source, machineId, load, walk]);

  const names = levels.slice(1).map(l => l.name);
  const level = levels.at(-1);
  const last = level?.pages.at(-1);

  const entries = level?.pages.flatMap(page => page.names) ?? [];
  const wanted = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(wanted);

  return {
    names,
    query,
    setQuery,
    matches,
    entries: entries.filter(matches),
    empty: entries.length === 0,
    ready: Boolean(level),
    canAdd: Boolean(last?.canAdd),
    more: Boolean(last?.more),
    loading,
    error,
    retry: () => retry.current(),
    open(name: string) {
      const page = level?.pages.find(p => p.names.includes(name));
      if (!page) return;
      void load(
        async () => [
          ...levels,
          { name, pages: [await source.browseFolders!(machineId!, { folder: page.folder, child: page.names.indexOf(name) })] },
        ],
        [...names, name],
        levels.length,
      );
    },
    up() {
      request.current++;
      setLoading(false);
      setError(null);
      setQuery("");
      if (levels.length > 1) setLevels(levels.slice(0, -1));
    },
    loadMore() {
      if (!level || !last) return;
      void load(
        async () => [
          ...levels.slice(0, -1),
          { ...level, pages: [...level.pages, await source.browseFolders!(machineId!, { folder: last.folder, next: true })] },
        ],
        names,
        levels.length,
      );
    },
    /** Runs a command on the open folder, once more with a new handle when the first one has expired. */
    async withFolder<T>(command: (folder: string) => Promise<T>): Promise<T> {
      try {
        return await command(last!.folder);
      } catch (reason) {
        if (codeOf(reason) !== "unknown_candidate") throw reason;
        const walked = await walk(names);
        if (walked.length !== levels.length) throw reason;
        setLevels(walked);
        return command(walked.at(-1)!.pages.at(-1)!.folder);
      }
    },
  };
}

export type Folders = ReturnType<typeof useFolders>;

const Hint = ({ keys, label }: { keys: string; label: string }) => (
  <span className="project-picker__hint">
    <kbd>{keys}</kbd>
    {label}
  </span>
);

/** The folder that is open, its search, and its rows. `shortcut` is what a row offers beside opening it. */
export function FolderPicker({
  folders,
  disabled,
  children,
  shortcut,
  onAdd,
}: {
  folders: Folders;
  disabled: boolean;
  /** Rows above the folders. The search does not filter them. */
  children?: React.ReactNode;
  shortcut?: (name: string) => React.ReactNode;
  /** ⌘ or Ctrl with Enter. */
  onAdd?: () => void;
}) {
  const { names, entries, loading, error, ready, query } = folders;
  const rows = error ? [] : entries;
  const count = rows.length + (folders.more && !error ? 1 : 0);
  const [highlight, setHighlight] = useState(-1);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const place = names.join("/");
  useEffect(() => setHighlight(-1), [place]);

  const row = (index: number) => list.current?.querySelector<HTMLElement>(`[data-row="${index}"]`);
  const move = (by: number) => {
    if (count === 0) return;
    const next = highlight < 0 ? (by > 0 ? 0 : count - 1) : (highlight + by + count) % count;
    setHighlight(next);
    row(next)?.scrollIntoView?.({ block: "nearest" });
  };
  const open = (name: string) => {
    folders.open(name);
    // The row goes away with its page, and the next key belongs to the new one.
    if (window.matchMedia?.("(pointer: fine)").matches) search.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composes(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) return onAdd?.();
      if (disabled || loading) return;
      const at = highlight < 0 && query.trim() ? 0 : highlight;
      const name = rows[at];
      if (name !== undefined) open(name);
      else if (at >= 0 && at === rows.length && folders.more) folders.loadMore();
    } else if (e.key === "Backspace" && !query && names.length > 0 && !disabled) {
      e.preventDefault();
      folders.up();
    }
  };

  return (
    <div className="bosun-folders" data-testid="folder-picker" aria-busy={loading || undefined}>
      <div className="bosun-folders__path">
        {names.length > 0 && (
          <button type="button" aria-label="上一级" data-testid="folder-up" disabled={disabled} onClick={folders.up}>
            <CornerLeftUp size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {/* The start of a long path is the part to leave out. */}
        <span className="truncate" dir="rtl" data-testid="folder-path">
          <bdi>{["主目录", ...names].join(" / ")}</bdi>
        </span>
      </div>
      <label className="bosun-folders__search">
        <Search size={16} strokeWidth={1.8} aria-hidden="true" />
        <input
          ref={search}
          data-testid="folder-search"
          aria-label="搜索当前文件夹"
          placeholder="搜索当前文件夹"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          value={query}
          disabled={disabled}
          onChange={e => {
            folders.setQuery(e.target.value);
            setHighlight(e.target.value.trim() ? 0 : -1);
          }}
          onKeyDown={onKeyDown}
        />
      </label>
      <ul className="bosun-folders__list" ref={list}>
        {children}
        {error ? (
          <li className="bosun-folders__note" role="alert">
            {error}
            <button type="button" onClick={folders.retry}>
              重试
            </button>
          </li>
        ) : !ready ? (
          <li className="bosun-folders__note"><Waiting>正在读取文件夹…</Waiting></li>
        ) : folders.empty ? (
          <li className="bosun-folders__note">{folders.canAdd ? "没有子文件夹，可以添加当前文件夹。" : "没有可浏览的文件夹。"}</li>
        ) : entries.length === 0 ? (
          <li className="bosun-folders__note">
            没有匹配项
            <button type="button" data-testid="folder-search-clear" onClick={() => folders.setQuery("")}>
              清除搜索
            </button>
          </li>
        ) : null}
        {rows.map((name, index) => (
          <li key={name} className="bosun-folders__item">
            <button
              type="button"
              className="bosun-folders__row"
              data-testid={`folder:${name}`}
              data-row={index}
              data-highlight={highlight === index || undefined}
              disabled={disabled || loading}
              onMouseEnter={() => setHighlight(index)}
              onClick={() => open(name)}
            >
              <Folder size={16} strokeWidth={1.8} aria-hidden="true" />
              <span className="truncate">{name}</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {shortcut?.(name)}
          </li>
        ))}
        {!error && folders.more && (
          <li>
            <button
              type="button"
              className="bosun-folders__row bosun-folders__row--more"
              data-row={rows.length}
              data-highlight={highlight === rows.length || undefined}
              disabled={disabled || loading}
              onClick={folders.loadMore}
            >
              {loading ? <Waiting>正在读取…</Waiting> : "加载更多文件夹"}
            </button>
          </li>
        )}
      </ul>
      <div className="bosun-folders__hints" aria-hidden="true">
        <Hint keys="↑↓" label="移动" />
        <Hint keys="Enter" label="进入" />
        <Hint keys="Backspace" label="返回" />
        {onAdd && <Hint keys={isApple() ? "⌘ Enter" : "Ctrl Enter"} label="添加" />}
      </div>
    </div>
  );
}
