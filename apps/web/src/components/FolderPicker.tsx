import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, CornerLeftUp, Folder } from "lucide-react";
import type { BosunDataSource, MachineId, ProjectFolders } from "@bosun/client-core";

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

export function directoryError(error: unknown, fallback: string): string {
  return ERROR_TEXT[codeOf(error)] ?? fallback;
}

/** Walks a machine's folders. The machine names each page by a handle that expires, so the names are kept to walk back. */
export function useFolders(source: BosunDataSource, machineId: MachineId | undefined) {
  const [levels, setLevels] = useState<Level[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    async (read: () => Promise<Level[]>, names: readonly string[]) => {
      const current = ++request.current;
      retry.current = () => void load(() => walk(names), names);
      setLoading(true);
      setError(null);
      try {
        const next = await read().catch(reason => {
          if (codeOf(reason) !== "unknown_candidate") throw reason;
          return walk(names);
        });
        if (current === request.current) setLevels(next);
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
    if (machineId && source.browseFolders) void load(() => walk([]), []);
    return () => {
      request.current++;
    };
  }, [source, machineId, load, walk]);

  const names = levels.slice(1).map(l => l.name);
  const level = levels.at(-1);
  const last = level?.pages.at(-1);

  return {
    names,
    entries: level?.pages.flatMap(page => page.names) ?? [],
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
      );
    },
    up() {
      request.current++;
      setLoading(false);
      setError(null);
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

export function FolderPicker({ folders, disabled, children }: { folders: Folders; disabled: boolean; children?: React.ReactNode }) {
  const { names, entries, loading, error, ready } = folders;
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
      <ul className="bosun-folders__list">
        {children}
        {error ? (
          <li className="bosun-folders__note" role="alert">
            {error}
            <button type="button" onClick={folders.retry}>
              重试
            </button>
          </li>
        ) : !ready ? (
          <li className="bosun-folders__note">正在读取文件夹…</li>
        ) : entries.length === 0 ? (
          <li className="bosun-folders__note">这里没有子文件夹。</li>
        ) : null}
        {!error &&
          entries.map(name => (
            <li key={name}>
              <button type="button" className="bosun-folders__row" data-testid={`folder:${name}`} disabled={disabled || loading} onClick={() => folders.open(name)}>
                <Folder size={16} strokeWidth={1.8} aria-hidden="true" />
                <span className="truncate">{name}</span>
                <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </li>
          ))}
        {!error && folders.more && (
          <li>
            <button type="button" className="bosun-folders__row bosun-folders__row--more" disabled={disabled || loading} onClick={folders.loadMore}>
              显示更多
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}
