import { profileOffer, runtimeWireId } from "../data/native-profiles";
import type { PermissionMode } from "../data/permissions";
import type { Machine, PendingAttachment } from "../data/types";
import type { ModelChoice } from "../models";
import { threadTarget, type PickerChoice } from "../projects/picker";
import type { WorkspaceChoiceModel } from "./newThreadWorkspace";

export function newThreadDestination(target: PickerChoice | null, workspace: WorkspaceChoiceModel) {
  return JSON.stringify([
    target && threadTarget(target), workspace.current(), workspace.projectFields(),
    workspace.scratch() && workspace.caps().scratch,
  ]);
}

/** Bind a deferred first message to the actual destination and resolved
 * options, not the remembered preference: validChoice can silently fall back
 * when inventory changes. Upload progress replaces attachment objects, so
 * compare their ordered IDs and use the latest committed objects at send. */
export function newThreadUploadKey(input: {
  machine: Machine | null;
  destination: string;
  selected: ModelChoice | null;
  mode: PermissionMode | null;
  attachments: readonly PendingAttachment[];
}) {
  const { machine, destination, selected, mode, attachments } = input;
  const offer = machine && selected ? profileOffer(machine, runtimeWireId(selected.runtime)) : undefined;
  return JSON.stringify([
    machine?.id, destination,
    selected?.runtime, selected?.model, selected?.effort, selected?.fast, mode,
    offer?.offered ? offer.profile : null,
    attachments.map(file => file.id),
  ]);
}
