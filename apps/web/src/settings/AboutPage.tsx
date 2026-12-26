import React from "react";
import { getDesktopBridgeConfig, type BosunDataSource } from "@bosun/client-core";
import { Row, Section } from "./parts.tsx";
import "../styles/settings.css";

/** 关于: what this build is. A row without a value is left out. */
export function AboutPage({ source }: { source: BosunDataSource }) {
  const desktop = getDesktopBridgeConfig();
  const rows = [
    { id: "version", label: "版本", value: desktop?.version ?? __BOSUN_WEB_VERSION__ },
    { id: "build", label: "构建", value: desktop ? desktop.build : __BOSUN_WEB_BUILD__ },
    { id: "client", label: "客户端", value: desktop ? "Bosun 桌面版" : "Bosun 网页版" },
    { id: "mode", label: "数据", value: source.mode === "demo" ? "演示数据" : undefined },
  ].filter(row => row.value);
  return (
    <div data-testid="settings-about-page" className="bosun-settings-body">
      <Section title="Bosun">
        {rows.map(({ id, label, value }, index) => (
          <Row key={id} label={label} last={index === rows.length - 1}><span className="set-keys" data-testid={`about-${id}`}>{value}</span></Row>
        ))}
      </Section>
    </div>
  );
}
