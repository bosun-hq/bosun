import React from "react";
import type { BosunDataSource, Machine } from "@bosun/client-core";
import { Button, ErrorLine } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { LocalMachineSteps, useLocalMachineAnswer } from "../components/LocalMachineModal.tsx";
import { Row, StateDot } from "./parts.tsx";
import "../styles/settings.css";

const PLATFORMS: Readonly<Record<string, string>> = { macos: "macOS", linux: "Linux" };

/** Whether this computer can be connected, or is being connected. */
export function localMachinePending(source: BosunDataSource): boolean {
  return Boolean((source.answerLocalMachineOffer && source.localMachineOffer?.()) || source.localMachine?.()?.step);
}

/** This computer while it is not connected: what connecting it means, its progress and what went wrong. */
export function ThisComputer({ source, machine }: { source: BosunDataSource; machine: Machine | undefined }) {
  const otherAccount = source.localMachineOffer?.() === "otherAccount" && Boolean(source.switchLocalMachineAccount);
  const { busy, error, answer } = useLocalMachineAnswer(source.connection() === "connected", allow =>
    otherAccount ? source.switchLocalMachineAccount!() : source.answerLocalMachineOffer!(allow));
  const local = source.localMachine?.() ?? null;
  const connecting = busy === true || local?.step !== undefined;
  // It was connected before, and only its service is down.
  const stopped = machine !== undefined;
  const platform = machine?.os ?? (local?.platform && (PLATFORMS[local.platform] ?? local.platform));
  return (
    <section data-testid="settings-local-machine-card">
      <header className="set-machine">
        <span><Icon name={platform === "Linux" ? "server-thin" : "notebook"} size={24} /></span>
        <div>
          <h2>{machine?.name || local?.name || "这台电脑"}</h2>
          <p role="status">
            <StateDot on={false} />
            {["本机", connecting ? "正在接入" : otherAccount ? "在另一个账号里" : stopped ? "后台服务没有运行" : "还没有接入", platform].filter(Boolean).join(" · ")}
          </p>
        </div>
        {source.answerLocalMachineOffer && !connecting && (
          <Button testId="settings-local-machine-btn" label={error ? "重试" : otherAccount ? "换到这个账号" : stopped ? "启动" : "接入"} compact
            disabled={busy !== null} onClick={() => answer(true)} />
        )}
      </header>
      {connecting ? <LocalMachineSteps step={local?.step} /> : error ? <ErrorLine testId="local-machine-error">{error}</ErrorLine> : (
        <p className="set-machine__note">
          {otherAccount
            ? "一台电脑同时只能在一个账号里。换过来后它会退出原来的账号；原来的会话不会带到这个账号，也不会从这台电脑上删除。"
            : stopped
            ? "启动后，你的设备就能继续让智能体在这里工作。"
            : "接入后，智能体就能在这台电脑上工作，你的其他设备也能给它派任务。Bosun 会安装一个后台服务，退出应用后仍会运行。接入后还会读取本机智能体的用量。"}
        </p>
      )}
    </section>
  );
}

/** For this computer when it is offline: its background service is stopped or gives no answer. */
export function RestartService({ source }: { source: BosunDataSource }) {
  const { busy, error, answer } = useLocalMachineAnswer(source.connection() === "connected", allow => source.answerLocalMachineOffer!(allow));
  if (!source.answerLocalMachineOffer) return null;
  return (
    <div className="set-divided">
      <Row last label="后台服务没有响应" detail="重启后这台电脑会重新上线。正在进行的回复可能会中断，会话和任务都不会丢。"
        note={error && <ErrorLine testId="settings-restart-service-error">{error}</ErrorLine>}>
        <Button testId="settings-restart-service" label={error ? "重试" : "重启服务"} busyLabel="正在重启…" busy={busy !== null} compact onClick={() => answer(true)} />
      </Row>
    </div>
  );
}
