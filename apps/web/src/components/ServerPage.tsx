import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  developmentServerUrl,
  type BosunDataSource,
  type DevelopmentServer,
  type DevelopmentServerPage,
  type Machine,
} from "@bosun/client-core";
import { buildStaticPage } from "../artifact/static-page.ts";
import { usePreferences } from "../state/preferences.tsx";
import { Waiting } from "./kit.tsx";

const REFRESH_MS = 5_000;

export const keyOf = (server: DevelopmentServer) => `${server.port}:${server.process?.pid ?? ""}`;
export const messageOf = (err: unknown) => (err instanceof Error && err.message ? err.message : "没有成功，请重试。");

/** A phone never runs Bosun, so `localhost` on it is never the machine. */
export const isPhone = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);

/** The servers of a thread, asked for again and again while the window shows. */
export function useServers(source: BosunDataSource, threadId: string, active: boolean) {
  const [servers, setServers] = useState<DevelopmentServer[]>([]);
  /** Whether the machine was asked already. */
  const [loaded, setLoaded] = useState(false);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    // What can't be read now may have ended, so nothing old stays on offer.
    const next = await source.developmentServers!(threadId).catch(() => []);
    if (latest.current !== request) return;
    setServers(next);
    setLoaded(true);
  }, [source, threadId]);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async () => {
      if (document.visibilityState === "visible") await refresh();
      if (!stopped) timer = setTimeout(() => void poll(), REFRESH_MS);
    };
    void poll();
    return () => {
      stopped = true;
      latest.current++;
      clearTimeout(timer);
      setServers([]);
      setLoaded(false);
    };
  }, [active, refresh]);
  return { servers, loaded, refresh };
}

/** Whether the page has something to show before its scripts run. */
function hasStaticContent(html: string): boolean {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  body.querySelectorAll("title, script, style, noscript, template").forEach(e => e.remove());
  return Boolean(body.textContent?.trim());
}

export interface ServerPageProps {
  source: BosunDataSource;
  threadId: string;
  machine: Machine;
  server: DevelopmentServer;
}

export interface ReadServerPage {
  page: DevelopmentServerPage | null;
  error: string | null;
  loading: boolean;
  again: () => void;
}

export function useServerPage({ source, threadId, server }: Omit<ServerPageProps, "machine">): ReadServerPage {
  const [page, setPage] = useState<DevelopmentServerPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setPage(null);
    setError(null);
    source.readDevelopmentServer!(threadId, server).then(
      next => current && setPage(next),
      err => current && setError(messageOf(err)),
    );
    return () => {
      current = false;
    };
    // The list makes new objects for the same server on each refresh.
  }, [source, threadId, server.port, server.process?.pid, attempt]);

  return { page, error, loading: !page && !error, again: useCallback(() => setAttempt(n => n + 1), []) };
}

/** The start page of a server on the machine of the thread. Nothing in it runs. */
export function ServerPage({ machine, server, read: { page, error } }: ServerPageProps & { read: ReadServerPage }) {
  const { resolvedTheme: theme } = usePreferences();
  const shown = useMemo(() => page && (page.html ? hasStaticContent(page.text) : Boolean(page.text.trim())), [page]);
  const srcDoc = useMemo(() => (page?.html ? buildStaticPage(page.text, { theme }) : ""), [page, theme]);
  return (
    <>
      <p className="bosun-server-preview__note">
        只显示首页的文字和内嵌样式，没有脚本和图片，也不能操作。要正常使用，请在“{machine.name}”的浏览器里打开{" "}
        <span className="mono">{developmentServerUrl(server)}</span>。
      </p>
      {error ? (
        <p role="alert" className="bosun-server-preview__note" style={{ color: "var(--danger)" }}>{error}</p>
      ) : !page ? (
        <p role="status" className="bosun-server-preview__note"><Waiting>正在读取…</Waiting></p>
      ) : (
        <>
          {page.status >= 400 && <p className="bosun-server-preview__note">这个服务返回了错误 {page.status}。</p>}
          {!shown ? (
            <p className="bosun-server-preview__note">{page.html ? "这个页面的内容由脚本生成，这里看不到。" : "这个页面是空的。"}</p>
          ) : page.html ? (
            <iframe className="bosun-server-preview__frame" title={`:${server.port} 的首页`} sandbox="" referrerPolicy="no-referrer" srcDoc={srcDoc} />
          ) : (
            <pre className="bosun-server-preview__frame mono">{page.text}</pre>
          )}
        </>
      )}
    </>
  );
}
