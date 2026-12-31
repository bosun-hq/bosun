import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  canStopDevelopmentServer,
  developmentServerUrl,
  listsDevelopmentServers,
  type BosunDataSource,
  type DevelopmentServer,
  type Machine,
  type ThreadSummary,
} from "@bosun/client-core";
import { usePanelOpeners } from "../state/panel-openers.ts";
import { Icon } from "./Icon.tsx";
import { ActionButton } from "./kit.tsx";
import { isPhone, keyOf, messageOf, ServerPage, useServerPage, useServers, type ServerPageProps } from "./ServerPage.tsx";
import { useModalFocus } from "./useModalFocus.ts";

/** The web servers that this thread's agent started and that still run: a number in the line under the header, which opens the list. */
export function ThreadServers({ source, thread, machine, inDetails = false }: {
  source: BosunDataSource;
  thread: ThreadSummary;
  machine: Machine | null | undefined;
  /** As a group of the details card. */
  inDetails?: boolean;
}) {
  const active = Boolean(source.developmentServers) && source.reachesDevelopmentServers !== false && listsDevelopmentServers(thread, machine);
  const { servers, refresh } = useServers(source, thread.id, active);
  const { openServer } = usePanelOpeners();
  const [preview, setPreview] = useState<DevelopmentServer | null>(null);
  const [stopping, setStopping] = useState<{ key: string; busy: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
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

  const list = (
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
                {source.readDevelopmentServer && (openServer || !machine.isLocal) && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => (openServer ? openServer(thread.id, server.port) : setPreview(server))}>预览</button>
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
  if (inDetails) return list;
  const names = servers.map(server => `:${server.port}`).join("、");
  return (
    <>
      <button
        type="button" className="thread-strip__item" data-testid="thread-servers-toggle" aria-expanded={open} aria-label={`正在运行的服务 ${names}`} title={`正在运行的服务 ${names}`}
        onClick={() => setOpen(!open)}
      >
        <Icon name="server" size={14} />
        <span className="thread-strip__label">服务</span>
        <span className="tabular">{servers.length}</span>
      </button>
      {(open || preview || error) && list}
    </>
  );
}

/** 预览 where there is no right panel. */
function ServerPreview({ onClose, ...shown }: ServerPageProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog);
  const read = useServerPage(shown);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="bosun-modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} className="bosun-modal bosun-server-preview" role="dialog" aria-modal="true" aria-labelledby="server-preview-title" data-testid="server-preview">
        <header className="bosun-modal__head">
          <h2 id="server-preview-title" className="bosun-modal__title">预览 :{shown.server.port}</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" autoFocus onClick={onClose}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body"><ServerPage {...shown} read={read} /></div>
        <footer className="bosun-modal__foot">
          <button type="button" className="btn btn--secondary" disabled={read.loading} onClick={read.again}>重新读取</button>
        </footer>
      </div>
    </div>
  );
}
