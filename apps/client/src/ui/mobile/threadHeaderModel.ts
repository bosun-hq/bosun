// What the thread page's header and status line say, from the thread, its machine and the relay connection. Pure.
import type { ConnectionState, Machine } from "../../data/types";
import { machineName } from "../../data/machine-name";

/** `machine`, `project` and `workspace` are the parts of `text`: the header draws them as texts in one line, so the end gives
 * way first (the workspace, then the project). */
export type Presence = { text: string; machine: string; project: string; workspace: string; online: boolean };

/** Where the thread works, for the presence line: its branch and how many other synced threads use the same directory. */
export type PresenceWorkspace = { branch: string; sharers: number };

/** `⎇ bosun/thr_…`, plus `+N` when shared; "" without a branch. */
export function workspaceSuffix(workspace: PresenceWorkspace | null | undefined): string {
  if (!workspace?.branch) return "";
  return [`⎇ ${workspace.branch}`, workspace.sharers > 0 ? `+${workspace.sharers} 本机已同步` : ""].filter(Boolean).join(" · ");
}

/** "Mac mini · pay-gateway · ⎇ main · +2 本机已同步" with the machine's dot; a machine the account has not heard of is called 另一台机器 and
 * counts as offline. */
export function presence(machine: Pick<Machine, "name" | "online"> | null | undefined, machineId: string, project: string,
  workspace?: PresenceWorkspace | null): Presence {
  const name = machineName(machine, machineId);
  const suffix = workspaceSuffix(workspace);
  return { text: [name, project, suffix].filter(Boolean).join(" · "), machine: name, project, workspace: suffix, online: !!machine?.online };
}

export type Banner = { kind: "recovery" | "connecting" | "relay-offline" | "machine-offline"; text: string };

/** The one line above the conversation when something is not as the dot suggests: the relay is down, reconnecting or needs recovery, or
 * the machine is offline (a message then waits on the relay until it is back). Nothing while all is well. */
export function threadBanner(state: {
  connection: ConnectionState;
  machine: Pick<Machine, "name" | "online" | "presenceUnknown"> | null | undefined;
  readOnly: boolean;
}): Banner | null {
  switch (state.connection) {
    case "needs_recovery": return { kind: "recovery", text: "历史验证失败，同步已暂停" };
    case "connecting":
    case "reconnecting": return { kind: "connecting", text: "正在重新连接…" };
    case "offline": return { kind: "relay-offline", text: "离线 · 恢复后同步" };
    case "connected":
      return state.machine && !state.machine.online && !state.machine.presenceUnknown && !state.readOnly
        ? { kind: "machine-offline", text: `${state.machine.name} 离线 · 消息会在它上线后送达` }
        : null;
  }
}

/** How far the timeline scrolls (pt) before the header's bottom edge is fully drawn. */
export const HEADER_EDGE_RAMP = 8;

/** Offsets below this (pt) count as the top: a scroll that rests a hair past 0 must not leave a faint line. */
export const HEADER_EDGE_EPSILON = 0.5;

/** The scroll offset as the header keeps it: the edge only tells apart 0 to `HEADER_EDGE_RAMP`, so the offset is clamped to it (a bounce
 * above the top is 0, everything past the ramp is one value) and a signal holding it changes only inside the ramp. */
export function headerEdgeOffset(offset: number): number {
  return Number.isFinite(offset) ? Math.min(Math.max(offset, 0), HEADER_EDGE_RAMP) : 0;
}

/** The header's bottom edge for the timeline's scroll offset: invisible at the top (under `HEADER_EDGE_EPSILON`, or pulled past it),
 * growing linearly over the first `HEADER_EDGE_RAMP` points, fully drawn after. With reduced motion there is no fade: the edge is shown
 * (1) once the ramp is half covered and hidden (0) before, so it never shows a value in between. */
export function headerEdgeOpacity(offset: number, reduceMotion = false): number {
  if (!Number.isFinite(offset) || offset < HEADER_EDGE_EPSILON) return 0;
  const fade = Math.min(offset / HEADER_EDGE_RAMP, 1);
  return reduceMotion ? (fade >= 0.5 ? 1 : 0) : fade;
}
