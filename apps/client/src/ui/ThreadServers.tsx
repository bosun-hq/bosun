import { computed, effect, platform, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { ProtocolError } from "@bosun/protocol";
import {
  serverDiscovery, type DevelopmentPortTarget, type DiscoveredListener,
  type ServerDiscovery, type VerifiedServerSnapshot,
} from "../data/server-discovery";
import { openPreviewSession } from "../data/preview-bridge";
import type { Store } from "../store";
import { listenerAddress, SERVER_TUNNEL } from "../data/detailsRows";
import { Button, Icon, IconButton, ink } from "./kit";

const statusText: Record<ServerDiscovery["state"], string> = {
  offline: "连接不可用，暂时无法发现服务器",
  unavailable: "服务器发现暂不可用",
  stale: "服务器列表已过期，正在等待刷新",
  empty: "此会话没有运行中的服务器",
  discovered: "端口操作暂不可用",
};

let previewOpens = 0;

/** A server of the thread (Desktop-Thread aside): host over how it runs, one 打开. 停止 is real but not drawn on the board:
 * where the machine can stop the server (never a disabled placeholder) its icon stays in the tree, so the keyboard and screen
 * readers reach it, and is drawn while the pointer is on the row or the icon has the focus, always on touch. */
function ServerRow(props: {
  id: string; address: string; detail: string; onPreview?: () => void; onStop?: () => void;
}) {
  const hot = signal(false);
  return (
    <View
      testID={`server:${props.id}`}
      onMouseEnter={() => hot.set(true)}
      onMouseLeave={() => hot.set(false)}
      class="min-h-12 flex-row items-center gap-3 rounded-lg"
    >
      <View class="shrink-0"><Icon name="globe" size={16} color={ink.description} /></View>
      <View class="min-w-0 flex-1">
        <Text class="font-mono text-sm text-title">{props.address}</Text>
        <Text class="truncate text-xs leading-4 text-description">{props.detail}</Text>
      </View>
      <If when={props.onStop}>
        <View testID={`stop-slot:${props.id}`} class="shrink-0" style={{ opacity: hot() || !platform.desktop ? 1 : 0 }}
          focusWithinStyle={{ opacity: 1 }}>
          <IconButton testID={`stop-server:${props.id}`} icon="stop" label={`停止 ${props.address}`} size={28}
            onPress={() => props.onStop?.()} />
        </View>
      </If>
      <View class="shrink-0">
        <Button
          testID={`open-server:${props.id}`}
          label="打开"
          variant="tertiary"
          compact
          leading={<Icon name="external" size={14} color={ink.description} />}
          disabled={!props.onPreview}
          onPress={() => props.onPreview?.()}
        />
      </View>
    </View>
  );
}

export function ThreadServers(props: { store: Store; now: () => number }) {
  const s = props.store;
  const source = s.source;
  const ports = source.developmentPorts;
  // A source without discovery may still report servers in the thread details; real discovery wins.
  const reports = !ports && !source.serverSnapshot;
  const threadId = computed(() => {
    const thread = s.summary();
    return thread && thread.id === s.selectedId() && thread.id === s.loadedId() && s.settled() ? thread.id : undefined;
  });
  const machineId = computed(() => threadId() ? s.summary()?.location.machineId : undefined);
  const machine = () => {
    const id = machineId();
    return id ? s.machine(id) : null;
  };
  const online = computed(() => machine()?.online);
  const target = () => {
    const thread = threadId();
    const writer = machineId();
    return thread && writer ? { threadId: thread, machineId: writer, online: online() } : undefined;
  };
  const snapshot = signal<VerifiedServerSnapshot | undefined>(undefined);
  const pending = signal(false);
  const notice = signal("");
  let selection: DevelopmentPortTarget | undefined;
  effect(() => {
    const selected = target();
    if (!ports || !selected || !selected.online || s.connection() !== "connected" ||
        s.view() !== "thread" || s.readOnly()) return;
    const scope = selection = { threadId: selected.threadId, machineId: selected.machineId };
    const unwatch = ports.watch(scope, (value) => snapshot.set(value));
    return () => {
      selection = undefined;
      unwatch();
      snapshot.set(undefined);
      pending.set(false);
      notice.set("");
    };
  });
  const discovery = computed((): ServerDiscovery | undefined => {
    const selected = target();
    if (!selected) return;
    const connection = s.connection();
    if (reports) {
      if (selected.online === false || (connection !== "connected" && connection !== "connecting")) return { state: "offline" };
      return s.details()?.servers.length ? undefined : { state: "empty" };
    }
    return serverDiscovery(ports ? snapshot() : source.serverSnapshot?.(selected.threadId), selected, connection, props.now());
  });
  const reported = () => reports && target() && !discovery() ? s.details()?.servers ?? [] : [];
  const listeners = () => {
    const current = discovery();
    return current?.state === "discovered" ? current.listeners : [];
  };
  const openReported = (address: string) => {
    const threadId = target()?.threadId;
    if (threadId && !source.readOnly && reported().some((entry) => entry.address === address && entry.preview)) {
      s.split.open({ kind: "preview", threadId, address });
    }
  };

  const canAct = () => ports && !pending() && !s.readOnly() && s.connection() === "connected" && online() === true;
  const macWriter = () => machine()?.os === "macOS";
  const stillSelected = (scope: DevelopmentPortTarget) =>
    selection === scope && s.selectedId() === scope.threadId && s.loadedId() === scope.threadId && s.settled() &&
    machineId() === scope.machineId && s.connection() === "connected" && online() === true && !s.readOnly();
  const action = async (kind: "preview" | "stop", listener: DiscoveredListener) => {
    const current = selection;
    if (!ports || !current || !canAct() || !stillSelected(current)) return;
    pending.set(true);
    notice.set("");
    try {
      if (kind === "stop") {
        if (macWriter()) return;
        const result = await AlertDialog.show({
          title: "停止开发服务器？",
          description: `${listenerAddress(listener.port)} · 此操作会向该服务器所属的进程组发出停止信号。`,
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "stop", label: "停止", role: "destructive" },
          ],
        });
        if (result.action !== "stop" || !stillSelected(current) || macWriter()) return;
        await ports.stop(current, listener);
        if (stillSelected(current)) notice.set("已请求停止，正在刷新服务器列表。");
      } else if (ports.interactive?.supports(current) && await ports.interactive.available().catch(() => false)) {
        // Interactive or snapshot is decided here, once (§5.8.1). The tab opens its own listener-scoped
        // session when it shows and closes it when it goes.
        const port = ports.interactive;
        if (stillSelected(current)) {
          s.split.open({
            kind: "preview", threadId: current.threadId, address: listenerAddress(listener.port),
            interactive: { id: String(++previewOpens), open: () => openPreviewSession(port, current, listener) },
          });
        }
      } else {
        const textSnapshot = await ports.preview(current, listener);
        if (stillSelected(current)) {
          s.split.open({ kind: "preview", threadId: current.threadId, address: listenerAddress(listener.port), textSnapshot });
        }
      }
    } catch (error) {
      if (!stillSelected(current)) return;
      const code = error instanceof ProtocolError ? error.code : "";
      if (code === "stale" || code === "denied") notice.set("服务器列表已变更，请刷新后重试。");
      else if (kind === "stop") notice.set(code === "timeout"
        ? "停止请求未收到回执，请查看刷新后的服务器列表。"
        : "此服务器无法安全停止。");
      else if (code === "unsupported_response" || code === "too_large") notice.set("此服务器响应无法显示为 HTTP 文本快照。");
      else notice.set("无法打开此服务器的预览。");
    } finally {
      if (selection === current) pending.set(false);
    }
  };

  // Nothing to list (no data, offline, expired) means no section, never placeholder text.
  return (
    <If when={reported().length > 0 || listeners().length > 0}>
    <View testID="details-servers" class="mx-3.5 gap-1 border-t border-hairline py-3">
      <Text class="pb-1 text-xs text-description">服务器</Text>
      <If when={discovery()?.state !== "discovered" || !ports ? discovery() : undefined}>
        {(current) => (
          <Text testID={`servers-${current().state}`} class="text-[13px] text-helper">
            {statusText[current().state]}
          </Text>
        )}
      </If>
      <Each of={reported()} key={(entry) => entry.address}>
        {(entry) => (
          <ServerRow
            id={entry().address}
            address={entry().address}
            detail={entry().detail}
            onPreview={entry().preview && !source.readOnly ? () => openReported(entry().address) : undefined}
          />
        )}
      </Each>
      <Each of={listeners()} key={(entry) => entry.listener}>
        {(entry) => (
          <ServerRow
            id={String(entry().port)} address={listenerAddress(entry().port)} detail={SERVER_TUNNEL}
            onPreview={canAct() ? () => void action("preview", entry()) : undefined}
            onStop={canAct() && !macWriter() ? () => void action("stop", entry()) : undefined}
          />
        )}
      </Each>
      <If when={notice()}>
        <Text testID="servers-action-status" class="text-xs text-description">{notice()}</Text>
      </If>
    </View>
    </If>
  );
}
