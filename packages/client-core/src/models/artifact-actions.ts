import { ProtocolError, type ArtifactDeleteCommand, type ArtifactReplyCommand } from "@bosun/protocol";
import type { ThreadId } from "../types.ts";

/** What the page of an artifact sends to its thread. */
export interface ArtifactReply {
  artifact: string;
  version: number;
  text?: string;
  data?: unknown;
}

/** `queued` when the agent is still busy with something else. */
export interface ArtifactReplyReceipt {
  disposition: "dispatched" | "queued" | "applied";
}

export const artifactReplyCommand = (thread: ThreadId, reply: ArtifactReply): ArtifactReplyCommand => ({
  op: "artifact_reply",
  thread,
  ...reply,
  origin: "user",
});

export const artifactDeleteCommand = (thread: ThreadId, artifact: string): ArtifactDeleteCommand => ({
  op: "artifact_delete",
  thread,
  artifact,
  origin: "user",
});

export function readArtifactReplyReceipt(answer: Record<string, unknown>, thread: ThreadId): ArtifactReplyReceipt {
  const { disposition } = answer;
  if (answer.thread !== thread || (disposition !== "dispatched" && disposition !== "queued" && disposition !== "applied")) {
    throw new ProtocolError("delivery_unknown", "The machine did not confirm the reply");
  }
  return { disposition };
}

export function checkArtifactDeleted(answer: Record<string, unknown>, thread: ThreadId): void {
  if (answer.disposition !== "applied" || answer.thread !== thread) {
    throw new ProtocolError("delivery_unknown", "The machine did not confirm the deletion");
  }
}
