import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  canStopDevelopmentServer,
  developmentServerUrl,
  listsDevelopmentServers,
  type BosunDataSource,
  type DevelopmentServer,
  type DevelopmentServerPage,
  type Machine,
  type ThreadSummary,
} from "@bosun/client-core";
import { buildSandboxedArtifactSrcDoc } from "./ArtifactPreviewPane.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import { usePreferences } from "../state/preferences.tsx";
import { ActionButton } from "./kit.tsx";

const REFRESH_MS = 5_000;

const keyOf = (server: DevelopmentServer) => `${server.port}:${server.process?.pid ?? ""}`;
const messageOf = (err: unknown) => (err instanceof Error && err.message ? err.message : "没有成功，请重试。");

/** A phone never runs Bosun, so `localhost` on it is never the machine. */
const isPhone = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);

function useServers(source: BosunDataSource, threadId: string, active: boolean) {
  const [servers, setServers] = useState<DevelopmentServer[]>([]);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    // What can't be read now may have ended, so nothing old stays on offer.
    const next = await source.developmentServers!(threadId).catch(() => []);
    if (latest.current === request) setServers(next);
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
    };
  }, [active, refresh]);
  return { servers, refresh };
}

/** The web servers that this thread's agent started and that still run. */
export function ThreadServers({ source, thread, machine, inDetails = false }: {
  source: BosunDataSource;
  thread: ThreadSummary;
  machine: Machine | null | undefined;
  /** As a group of the details card. */
  inDetails?: boolean;
}) {
  const active = Boolean(source.developmentServers) && source.reachesDevelopmentServers !== false && listsDevelopmentServers(thread, machine);
  const { servers, refresh } = useServers(source, thread.id, active);
  const [preview, setPreview] = useState<DevelopmentServer | null>(null);
  const [stopping, setStopping] = useState<{ key: string; busy: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setPreview(null);
    setStopping(null);
    setError(null);
  }, [thread.id]);
  if (!active || !machine || (servers.length === 0 && !preview && !error)) return null;

  const stop = async (server: DevelopmentServer) => {
    setStopping({ key: keyOf(server), busy: true });
    setError(null);
    try {
      await source.stopDevelopmentServer!(thread.id, server);
    } catch (err) {
      setError(messageOf(err));
    }
    setStopping(null);
    await refresh();
  };
  const links = !isPhone();

  return (
    <section className={inDetails ? "bosun-details__section bosun-details__servers" : "bosun-thread-servers"} aria-label="正在运行的服务" data-testid={inDetails ? "details-servers" : "thread-servers"}>
      {inDetails && <h3>服务器</h3>}
      {servers.map(server => {
        const confirm = stopping?.key === keyOf(server);
        return (
          <div key={keyOf(server)} className="bosun-thread-servers__row" data-testid={`thread-server:${server.port}`}>
            <span className="mono tabular bosun-thread-servers__port">:{server.port}</span>
            <span className="truncate bosun-thread-servers__process">{server.process?.name}</span>
            {confirm ? (
              <>
                <span>停止这个服务？</span>
                <button type="button" className="btn btn--ghost btn--sm" disabled={stopping.busy} onClick={() => setStopping(null)}>取消</button>
                <ActionButton type="button" className="btn btn--danger btn--sm" disabled={stopping.busy} onClick={() => stop(server)}>
                  {stopping.busy ? "停止中…" : "停止"}
                </ActionButton>
              </>
            ) : (
              <>
                {links && (
                  <a className="btn btn--ghost btn--sm" href={developmentServerUrl(server)} target="_blank" rel="noopener noreferrer">打开</a>
                )}
                {!machine.isLocal && source.readDevelopmentServer && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPreview(server)}>预览</button>
                )}
                {source.stopDevelopmentServer && canStopDevelopmentServer(machine) && (
                  <button type="button" className="btn btn--ghost btn--sm" disabled={stopping?.busy} onClick={() => setStopping({ key: keyOf(server), busy: false })}>停止</button>
                )}
              </>
            )}
          </div>
        );
      })}
      {error && <div role="alert" style={{ color: "var(--danger)" }}>{error}</div>}
      {servers.length > 0 && links && !machine.isLocal && (
        <div className="bosun-thread-servers__note">“打开”只在“{machine.name}”自己的浏览器里有用，在别的电脑上请用“预览”。</div>
      )}
      {preview && (
        <ServerPreview key={keyOf(preview)} source={source} threadId={thread.id} machine={machine} server={preview} onClose={() => setPreview(null)} />
      )}
    </section>
  );
}

/** Whether the page has something to show before its scripts run. */
function hasStaticContent(html: string): boolean {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  body.querySelectorAll("title, script, style, noscript, template").forEach(e => e.remove());
  return Boolean(body.textContent?.trim());
}

function ServerPreview({ source, threadId, machine, server, onClose }: {
  source: BosunDataSource;
  threadId: string;
  machine: Machine;
  server: DevelopmentServer;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog);
  const { resolvedTheme: theme } = usePreferences();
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const shown = useMemo(() => page && (page.html ? hasStaticContent(page.text) : Boolean(page.text.trim())), [page]);
  const srcDoc = useMemo(() => (page?.html ? buildSandboxedArtifactSrcDoc(page.text, { theme }) : ""), [page, theme]);

  return (
    <div className="bosun-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} className="bosun-modal bosun-server-preview" role="dialog" aria-modal="true" aria-labelledby="server-preview-title" data-testid="server-preview">
        <header className="bosun-modal__head">
          <h2 id="server-preview-title" className="bosun-modal__title">预览 :{server.port}</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" autoFocus onClick={onClose}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body">
          <p className="bosun-server-preview__note">
            只显示首页的文字和内嵌样式，没有脚本和图片，也不能操作。要正常使用，请在“{machine.name}”的浏览器里打开{" "}
            <span className="mono">{developmentServerUrl(server)}</span>。
          </p>
          {error ? (
            <p role="alert" className="bosun-server-preview__note" style={{ color: "var(--danger)" }}>{error}</p>
          ) : !page ? (
            <p role="status" className="bosun-server-preview__note">正在读取…</p>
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
        </div>
        <footer className="bosun-modal__foot">
          <button type="button" className="btn btn--secondary" disabled={!page && !error} onClick={() => setAttempt(n => n + 1)}>重新读取</button>
        </footer>
      </div>
    </div>
  );
}
