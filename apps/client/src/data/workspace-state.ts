// The workspace item's states as a person reads them. A module of its own: the chip and the attach picker both name them,
// and import each other's rules otherwise.
import type { WorkspaceView } from "@bosun/protocol";

export const STATE_LABEL: Record<WorkspaceView["state"], string> = {
  active: "活跃", kept: "保留", eligible: "可清理", cleaned: "已清理",
};
