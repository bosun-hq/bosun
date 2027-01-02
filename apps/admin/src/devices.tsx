import type { AdminDevice } from "../../api/src/admin-page.ts";
import { Badge } from "@/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { CopyableId } from "./copy-button";
import { formatTime } from "./format";
import { PageTitle } from "./layout";

const roles: Record<string, string> = { client: "客户端", machine: "机器" };

function DeviceState({ revokedAt, online }: AdminDevice) {
  if (revokedAt !== undefined) return <Badge variant="secondary">已移除</Badge>;
  return online ? <Badge variant="outline" className="[--ui-badge-outline-bg:var(--success-weak)] [--ui-badge-outline-border:transparent] [--ui-badge-outline-foreground:var(--success)]">在线</Badge> : <Badge variant="secondary">离线</Badge>;
}

export function Devices({ account, devices }: { account?: string; devices: AdminDevice[] }) {
  return (
    <section>
      <PageTitle title="我的设备" detail={account ? "登录了你账号的手机、电脑和机器。要移除设备，请在 Bosun 应用的设置里操作。" : "这个账号还没有在 Bosun 应用里登录过，所以没有设备。"} />
      {account && (
        <>
          <div className="mb-4 flex min-w-0 items-center gap-2 text-sm"><span className="shrink-0 text-muted-foreground">账户 ID</span><CopyableId value={account} label="账户 ID" /></div>
          <div className="dt-scroll overflow-x-auto">
            <Table className="min-w-[760px] table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[240px]">设备 ID</TableHead><TableHead className="w-24">类型</TableHead><TableHead className="w-24">状态</TableHead>
                  <TableHead>添加时间</TableHead><TableHead>最近在线</TableHead><TableHead>移除时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {devices.map(device => (
                  <TableRow key={device.device}>
                    <TableCell><CopyableId value={device.device} label="设备 ID" /></TableCell>
                    <TableCell>{roles[device.role] ?? device.role}</TableCell>
                    <TableCell><DeviceState {...device} /></TableCell>
                    {[device.addedAt, device.lastSeen, device.revokedAt].map((at, index) => <TableCell key={index} className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">{formatTime(at)}</TableCell>)}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </section>
  );
}
