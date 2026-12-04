// One delegation can raise two `approval_request` cards on the same thread, and both read `bosun · spawn_task`:
//  - the runtime's own consent (Codex asks to run its spawn_task tool): `data.native` names the runtime's ids;
//  - the daemon's task authorization (§8.4, TaskApproval): `data.native` is null and `input` is the resolved action.
// Their inputs do not match (the first is the raw call, the second carries `digest`, `attempt` and the resolved
// mode/workspace) and neither names the other, so the client cannot prove they are one decision. Each stays its own
// signed card (hard rule 3); only the title says which of the two a card is.
import type { NativeIds } from "@bosun/protocol";

export const DAEMON_SPAWN_LABEL = "Bosun 子任务授权";
const RUNTIME_SPAWN_LABEL: Record<string, string> = {
  codex: "Codex 请求派发子任务",
  claude: "Claude Code 请求派发子任务",
};

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The title of a `bosun.spawn_task` / `bosun.spawn_tasks` approval: whose decision it is. Anything else, or a record that does not say
 * (no `native` field, an unknown runtime), keeps the plain tool name. */
export function delegationApprovalLabel(
  server: string, name: string, dataNative: unknown, recordNative?: NativeIds,
): string | undefined {
  if (server !== "bosun" || (name !== "spawn_task" && name !== "spawn_tasks")) return undefined;
  if (dataNative === null) return DAEMON_SPAWN_LABEL;
  const provider = object(dataNative).provider ?? recordNative?.provider;
  return typeof provider === "string" ? RUNTIME_SPAWN_LABEL[provider] : undefined;
}
