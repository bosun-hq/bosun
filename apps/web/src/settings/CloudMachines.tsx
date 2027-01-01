import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CLOUD_AGENT_NAMES, cloudMachineError,
  type BosunDataSource, type CloudAgent, type CloudMachine, type CloudMachineList, type CloudMachineOperation, type CloudMachinesPort,
} from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Modal } from "../components/kit.tsx";
import { useRemovals } from "./device-dialogs.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import "../styles/settings.css";

const STATES: Record<CloudMachine["state"], string> = {
  starting: "正在启动", running: "运行中", sleeping: "已休眠", failed: "没有创建成功", deleting: "正在删除", unknown: "暂时查不到状态",
};
const MOVING = new Set<CloudMachine["state"]>(["starting", "deleting"]);
type Change = Exclude<CloudMachineOperation, "list">;

export interface Sandboxes {
  port: CloudMachinesPort;
  list: CloudMachineList;
  show(next: CloudMachineList | undefined): void;
  /** Which of the account's devices they are. */
  devices: ReadonlySet<string>;
}

/**
 * The sandboxes of this account, read again while something shows them: often while one changes. Nothing for an account that the
 * operator of the server has not allowed, so that nobody else sees that they exist.
 */
export function useSandboxes(source: BosunDataSource, shown = true): Sandboxes | undefined {
  const port = shown ? source.cloudMachines : undefined;
  const [list, setList] = useState<CloudMachineList>();
  const turn = useRef(0);
  const show = useCallback((next: CloudMachineList | undefined) => { turn.current++; setList(next); }, []);
  const moving = list?.machines.some(machine => MOVING.has(machine.state)) ?? false;
  useEffect(() => {
    if (!port) { show(undefined); return; }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const mine = turn.current;
      // What was there stays when the server does not answer.
      await port.list().then(next => { if (!stopped && mine === turn.current) setList(next); }, () => {});
      if (!stopped) timer = setTimeout(read, moving ? 3_000 : 30_000);
    };
    if (moving) timer = setTimeout(read, 3_000);
    else void read();
    return () => { stopped = true; clearTimeout(timer); };
  }, [port, moving, show]);
  const devices = useMemo(() => new Set(list?.machines.flatMap(machine => machine.device ?? [])), [list]);
  return port && list && list.agents.length > 0 ? { port, list, show, devices } : undefined;
}

/** What a sandbox is, and the one of each agent. */
export function SandboxPanel({ source, sandboxes: { port, list, show }, onOpen }: {
  source: BosunDataSource; sandboxes: Sandboxes; onOpen?: (device: string) => void;
}) {
  const [busy, setBusy] = useState<{ agent: CloudAgent; op: Change }>();
  const [failed, setFailed] = useState<{ agent: CloudAgent; text: string }>();
  const [deleting, setDeleting] = useState<CloudMachine>();
  const { remove } = useRemovals(source);

  const known = new Set<string>(source.machines().map(machine => machine.id));
  const change = async (op: Change, agent: CloudAgent): Promise<boolean> => {
    setBusy({ agent, op });
    setFailed(undefined);
    try {
      show(await port.change(op, agent));
      return true;
    } catch (error) {
      setFailed({ agent, text: error instanceof Error && /\p{Script=Han}/u.test(error.message) ? error.message : cloudMachineError("") });
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  const erase = async ({ agent, device }: CloudMachine) => {
    // Its keys are gone with its disk, so it can never come back as this device.
    if (await change("delete", agent) && device && source.removeDevice && source.devices().some(item => item.device === device && !item.revokedAt)) await remove(device);
  };

  return (
    <div className="set-sandbox" data-testid="cloud-machines">
      <div className="set-sandbox__intro">
        <p>不用自己准备机器。Sandbox 是一个云端的隔离环境，里面装好了一个智能体和 Bosun 服务，创建后会自动接入你的账号。</p>
        <Bullets lines={[
          "由 Berth 提供。Berth 是一个自托管的应用和沙箱平台，运行在管理员自己的服务器上",
          "代码、会话和智能体登录保存在它自己的数据盘上，休眠后也会保留",
          "休眠后再唤醒，会自动换成最新的镜像，数据不变",
          "服务器的管理员可以读取里面的内容",
        ]} />
      </div>
      <Section title="我的 Sandbox">
        {list.agents.map((agent, index) => {
          const machine = list.machines.find(item => item.agent === agent);
          const error = failed?.agent === agent ? failed.text : machine?.error && cloudMachineError(machine.error);
          const button = (op: Change, label: string, busyLabel: string) => (
            <Button key={op} testId={`cloud-${op}:${agent}`} label={label} busyLabel={busyLabel} compact disabled={busy !== undefined}
              busy={busy?.agent === agent && busy.op === op} onClick={() => void change(op, agent)} />
          );
          return (
            <Row key={agent} last={index === list.agents.length - 1} label={CLOUD_AGENT_NAMES[agent]}
              detail={machine
                ? <span data-testid={`cloud-state:${agent}`} role="status" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <StateDot on={machine.state === "running"} />{STATES[machine.state]}
                  </span>
                : "还没有创建"}
              note={error ? <ErrorLine testId={`cloud-error:${agent}`}>{error}</ErrorLine>
                : machine?.state === "starting" && !machine.device && <div className="bosun-setting-row__detail">请保持 Bosun 打开，直到它接入账号。</div>}>
              <span style={{ display: "inline-flex", gap: 8 }}>
                {onOpen && machine?.device && known.has(machine.device) && machine.state !== "deleting" && (
                  <Button testId={`cloud-open:${agent}`} label="设置" variant="tertiary" compact onClick={() => onOpen(machine.device!)} />
                )}
                {!machine && button("create", "创建", "正在创建…")}
                {machine?.state === "failed" && machine.error !== "lost" && button("create", "重试", "正在重试…")}
                {machine?.state === "running" && button("stop", "休眠", "正在休眠…")}
                {machine?.state === "sleeping" && button("start", "唤醒", "正在唤醒…")}
                {machine && machine.state !== "deleting" && (machine.state !== "starting" || machine.device) && (
                  <Button testId={`cloud-delete:${agent}`} label="删除…" variant="tertiary" compact disabled={busy !== undefined} onClick={() => setDeleting(machine)} />
                )}
              </span>
            </Row>
          );
        })}
      </Section>
      {deleting && (
        <Modal id="cloud-delete-dialog" title={`删除${deleting.name}？`} onClose={() => setDeleting(undefined)}
          footer={request => <>
            <Button testId="cloud-delete-cancel" label="取消" variant="tertiary" onClick={request} />
            <Button testId="cloud-delete-confirm" label="删除" variant="danger-soft" onClick={() => { setDeleting(undefined); void erase(deleting); }} />
          </>}>
          <Bullets lines={[
            "它的数据盘会一起删除，没有推送的代码和文件无法恢复",
            "它会从你的账号中移除，它写入的会话变为只读",
            "只是暂时不用的话，休眠就可以，数据会保留",
          ]} />
        </Modal>
      )}
    </div>
  );
}
