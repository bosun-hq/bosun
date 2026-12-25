import React from "react";
import { developmentServerUrl, listsDevelopmentServers, type BosunDataSource, type DevelopmentServer, type Machine, type ThreadSummary } from "@bosun/client-core";
import type { PanelTab } from "../state/right-panel.ts";
import { Icon } from "./Icon.tsx";
import { isPhone, keyOf, ServerPage, useServerPage, useServers, type ServerPageProps } from "./ServerPage.tsx";

const machineOf = (source: BosunDataSource, thread: ThreadSummary) => source.machines().find(({ id }) => id === thread.location.machineId);

/** Whether the pages of this thread's servers can be shown here. */
export function canShowServers(source: BosunDataSource | undefined, thread: ThreadSummary): source is BosunDataSource {
  return Boolean(source?.developmentServers && source.readDevelopmentServer) && source!.reachesDevelopmentServers !== false
    && listsDevelopmentServers(thread, machineOf(source!, thread));
}

function Page({ servers, onPick, ...shown }: ServerPageProps & { servers: readonly DevelopmentServer[]; onPick: (port: number) => void }) {
  const read = useServerPage(shown);
  const { server } = shown;
  return (
    <>
      <div className="browser-panel__bar">
        <button type="button" className="bosun-chrome-icon-btn" aria-label="重新读取" title="重新读取" disabled={read.loading} data-loading={read.loading || undefined} onClick={read.again}>
          <Icon name="refresh" size={14} />
        </button>
        {servers.length > 1 ? (
          <select className="mono browser-panel__address" aria-label="服务" value={server.port} onChange={event => onPick(Number(event.target.value))}>
            {servers.map(entry => <option key={keyOf(entry)} value={entry.port}>localhost:{entry.port}{entry.process ? ` · ${entry.process.name}` : ""}</option>)}
          </select>
        ) : (
          <span className="mono truncate browser-panel__address">localhost:{server.port}{server.process ? ` · ${server.process.name}` : ""}</span>
        )}
        {shown.machine.isLocal && !isPhone() && (
          <a className="bosun-chrome-icon-btn" href={developmentServerUrl(server)} target="_blank" rel="noopener noreferrer" aria-label="在系统浏览器打开" title="在系统浏览器打开">
            <Icon name="external" size={14} />
          </a>
        )}
      </div>
      <div className="browser-panel__page"><ServerPage {...shown} read={read} /></div>
    </>
  );
}

/** 浏览器 in the right panel: the start page of a server that the thread's agent runs. */
export function BrowserPanel({ source, thread, tab, onPick }: {
  source: BosunDataSource | undefined;
  thread: ThreadSummary;
  tab: Extract<PanelTab, { kind: "browser" }>;
  onPick: (port: number) => void;
}) {
  const reachable = canShowServers(source, thread);
  const { servers, loaded } = useServers(source!, thread.id, reachable);
  const machine = source && machineOf(source, thread);
  const server = servers.find(({ port }) => port === tab.port) ?? (tab.port === undefined ? servers[0] : undefined);
  if (!reachable || !machine || !server) {
    const text = !reachable ? "现在连不上这台机器上的服务。"
      : !loaded ? "正在查找服务…"
      : tab.port !== undefined ? `:${tab.port} 上的服务已经停了。`
      : "本线程没有正在运行的服务。Agent 启动网页服务后，会出现在这里。";
    return (
      <div className="browser-panel browser-panel--empty" data-testid="browser-panel" role="status">
        <span>{text}</span>
        {reachable && loaded && tab.port !== undefined && servers.length > 0 && (
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => onPick(servers[0]!.port)}>看 :{servers[0]!.port}</button>
        )}
      </div>
    );
  }
  return (
    <div className="browser-panel" data-testid="browser-panel">
      <Page key={keyOf(server)} source={source} threadId={thread.id} machine={machine} server={server} servers={servers} onPick={onPick} />
    </div>
  );
}
