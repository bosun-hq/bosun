// What a data source signs for the actions on paused work (§8.8, §8.1b, §5.7). Absent from a source with no signed commands:
// nothing is then drawn.
import type { HandoffPreview, PermissionMode, ReassignDestination, ProfileId, TaskCarry } from "@bosun/protocol";
import type { PausedOutcome } from "./paused-actions";
import type { ThreadSettings } from "../commands/types";

export type AttemptBinding = { item: string; task: string; attempt: string };

export type ReassignBinding = AttemptBinding & {
  to: ReassignDestination;
  /** The digest of the action the person confirmed, and the card's mode. */
  digest: string;
  mode: PermissionMode;
  carry?: TaskCarry;
};

export type PausedActionPort = {
  reassign(parent: string, binding: ReassignBinding): Promise<PausedOutcome>;
  preview(parent: string, binding: AttemptBinding): Promise<{ preview: HandoffPreview } | PausedOutcome>;
  giveUp(parent: string, binding: AttemptBinding & { target: string }): Promise<PausedOutcome>;
  endPause(thread: string, pauseId: string): Promise<void>;
  switchAtPause(thread: string, expectedRuntimeEpoch: number, runtime: string, pauseId: string, settings?: ThreadSettings,
    profile?: ProfileId): Promise<void>;
  /** The destination's own `task_handoff` notice of an attempt, from its child thread. */
  handoffNotice(childThread: string, attempt: string): Promise<{ entries: number; dropped: number; delivered: string } | undefined>;
};
