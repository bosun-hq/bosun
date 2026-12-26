import React, { useState } from "react";
import { formatBytes, getDesktopBridgeConfig, runtimeMeta, type BosunDataSource, type RuntimeId } from "@bosun/client-core";
import { clearFilePreviews, filePreviewBytes } from "../files/useFilePreview.ts";
import { pictureBytes, trimPictures } from "../state/pictures.ts";
import { Group } from "./phone-kit.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

const CONNECTIONS = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
} as const;

const UPDATE_CHECKS =
  "只有在你为某台机器开启后，它才会向 registry.npmjs.org 和 formulae.brew.sh 查询已安装 CLI 的最新版本，每个大约最多每 6 小时一次。" +
  "对方能看到这台机器的出口 IP 地址、请求时间、TLS 服务器名称和所查的软件包名称。" +
  "请求不带任何机器、设备、账号、项目或线程标识，也不带路径、已装版本、凭据或配置值。";

interface Fact { id: string; label: string; value: React.ReactNode; detail?: string }

const onOff = (value: boolean) => value ? "已开启" : "已关闭";
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** What each machine says about the session logs and telemetry of its agents. */
function agentPrivacy(source: BosunDataSource): { runtime: RuntimeId; facts: Fact[] }[] {
  const found = new Map<RuntimeId, Fact[]>();
  for (const machine of machinesInUse(source)) {
    for (const { id, privacy } of machine.runtimes) {
      const said = [
        privacy?.sessionLogUpload !== undefined && `会话日志上传${onOff(privacy.sessionLogUpload)}`,
        privacy?.telemetry !== undefined && `遥测${onOff(privacy.telemetry)}`,
      ].filter(Boolean).join("，");
      if (said) found.set(id, [...found.get(id) ?? [], { id: machine.id, label: machine.name, value: said }]);
    }
  }
  return [...found].map(([runtime, facts]) => ({ runtime, facts }));
}

/** The pictures and files that were opened, which are kept in memory only. */
function PreviewCache() {
  const [, redraw] = useState(0);
  const pictures = pictureBytes();
  const files = filePreviewBytes();
  return (
    <span className="set-relay">
      <small data-testid="settings-cache-size">{formatBytes(pictures.all + files)} · 只在内存里，退出后清除</small>
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        data-testid="settings-cache-clear"
        disabled={pictures.unused + files === 0}
        onClick={() => {
          clearFilePreviews();
          trimPictures(0);
          redraw(n => n + 1);
        }}
      >
        清空缓存
      </button>
    </span>
  );
}

/** 隐私与加密: what Bosun guarantees, and what this client sees of it. */
export function PrivacyPage({ source, relayUrl, phone = false }: { source: BosunDataSource; relayUrl?: string; phone?: boolean }) {
  const demo = source.mode === "demo";
  const connection = source.connection();
  const desktop = getDesktopBridgeConfig() !== null;
  const relay = source.relayUrl ?? relayUrl;
  const encryption: Fact[] = [
    { id: "e2e", label: "端到端加密", value: "已开启", detail: "对话和审批只在你账号的设备之间加密传输，中继看不到内容。" },
    {
      id: "relay", label: "中继",
      value: (
        <span className="set-relay">
          <StateDot on={!demo && connection === "connected"} />
          <small data-testid="settings-privacy-connection">{demo ? "演示数据，没有连接" : CONNECTIONS[connection]}</small>
          {!demo && relay && <code data-testid="settings-privacy-relay">{hostOf(relay)}</code>}
        </span>
      ),
    },
    {
      id: "devices", label: "谁能加入新设备", value: "能登录账号或控制服务器的人",
      detail: "他们可以加入新设备，并看到同步的对话。有新设备加入时，你已登录的设备会收到提醒，不是你的可以马上移除。",
    },
    { id: "keys", label: "设备密钥", value: demo ? "演示模式没有密钥" : desktop ? "仅本机，在系统钥匙串里" : "仅本机，在这个浏览器里" },
  ];
  const parts: { title: string; facts: Fact[] }[] = [
    { title: "加密", facts: encryption },
    { title: "数据", facts: [{ id: "telemetry", label: "使用数据和崩溃报告", value: "不发送" }, { id: "cache", label: "本机缓存", value: <PreviewCache />, detail: "打开过的图片和文件预览。" }] },
    ...agentPrivacy(source).map(({ runtime, facts }) => ({ title: runtimeMeta(runtime).label, facts })),
  ];
  const checks = <p className={phone ? "settings-note" : "set-hint"} data-testid="settings-privacy-updates">{UPDATE_CHECKS}</p>;
  if (phone) {
    return <>
      {parts.map(({ title, facts }) => (
        <Group key={title} label={title}>
          {facts.map(({ id, label, value }) => (
            <div key={id} className="settings-row" data-wrap data-testid={`privacy-${id}`}>
              <span className="settings-row__title">{label}</span>
              <span className="settings-row__value">{value}</span>
            </div>
          ))}
        </Group>
      ))}
      <section>
        <div className="section-label"><span>CLI 版本检查</span></div>
        {checks}
      </section>
    </>;
  }
  return (
    <div data-testid="settings-privacy-page" className="bosun-settings-body">
      {parts.map(({ title, facts }) => (
        <Section key={title} title={title}>
          {facts.map(({ id, label, value, detail }, index) => (
            <Row key={id} label={label} detail={detail} last={index === facts.length - 1}><span className="set-value">{value}</span></Row>
          ))}
        </Section>
      ))}
      <Section title="CLI 版本检查">{checks}</Section>
    </div>
  );
}
