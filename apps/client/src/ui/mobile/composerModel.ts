// What the thread page's composer decides, without drawing: which button the bar shows, the placeholder, and how the files
// the person picked or pasted become the composer's attachments (the same limits as the desktop's 添加附件).
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IMAGE_BYTES,
  pendingFromPickedFiles,
} from "../../data/attachment-storage";
import type { PendingAttachment } from "../../data/types";

export type Trailing = { kind: "stop" } | { kind: "send"; disabled: boolean };

/** Text-only rows still say what is waiting when the message contains only files or references. */
export function queueRowText(text: string, files = 0, refs = 0): string {
  return text.trim() ? text : [files ? `${files} 个附件` : "", refs ? `${refs} 条引用` : ""].filter(Boolean).join(" · ");
}

/** Mobile-Composer's one trailing button: stop (a black circle) while a run is active and the field is empty, send as soon as there is
 * something to send. With nothing to send and no run it is the dimmed send arrow the board draws, never a missing button. Send is also
 * dimmed while a failed upload holds the message back. */
export function trailing(state: { working: boolean; hasContent: boolean; canSend: boolean }): Trailing {
  if (state.hasContent) return { kind: "send", disabled: !state.canSend };
  return state.working ? { kind: "stop" } : { kind: "send", disabled: true };
}

/** The field's placeholder: the board's copy while a run is going, a plain "回复" otherwise; the usage limit's own line wins. */
export function placeholderOf(state: { working: boolean; limit: string | null }): string {
  return state.limit ?? (state.working ? "插话，或排队一条消息" : "回复");
}

/** How a message sent during a run goes: queued behind the turn, or interjected into it now. */
export type SendKind = "queue" | "interject";

/** What a long press on send offers: both ways, while a run is active and the usage limit does not decide for you (it always queues).
 * Nothing otherwise: a plain tap does what the account's preference says (`duringRun`), as it always did. */
export function sendChoices(state: { working: boolean; gated: boolean; hasContent: boolean }): { id: SendKind; label: string }[] {
  return state.working && !state.gated && state.hasContent ? [{ id: "queue", label: "排队" }, { id: "interject", label: "立即插话" }] : [];
}

/** The screen reader's custom actions on the send button: the same two choices, by the names `sendKindOf` reads back. */
export const sendActions = (choices: readonly { id: SendKind; label: string }[]) => choices.map((choice) => ({ name: choice.id, label: choice.label }));

/** The send kind an action or a choice names; null for anything else. */
export const sendKindOf = (name: string | null): SendKind | null => name === "queue" || name === "interject" ? name : null;

/** The hardware keyboard's shortcuts act only while the bar is what the person is looking at: nothing over it (a sheet, or another page
 * pushed over the thread: the draft is out of sight there) and no input-method composition pending (marked text is not yet part of the
 * message). */
export const shortcutsAllowed = (state: { covered: boolean; composing: boolean }): boolean => !state.covered && !state.composing;

/** Which store entry carries `kind`: `submit` follows the account's preference, `submitAlternate` the other way (the desktop's ⌘↵). */
export function sendMethod(kind: SendKind, queuesByDefault: boolean): "submit" | "submitAlternate" {
  return (kind === "queue") === queuesByDefault ? "submit" : "submitAlternate";
}

/** What the send button says to a screen reader: where the message goes while a run is active. */
export function sendLabel(state: { working: boolean; gated: boolean; queuesByDefault: boolean }): string {
  return state.gated ? "排队发送" : state.working ? (state.queuesByDefault ? "排队发送" : "插话发送") : "发送";
}

/** The input's tallest height: six lines, fewer where the keyboard and the window leave no room (a phone on its side), so the row of
 * controls under the text stays on screen. */
export function fieldMaxHeight(room: { windowHeight: number; keyboardHeight: number; topInset: number }, line = 24): number {
  // The header, the controls' row, the bar's padding and a little of the conversation stay.
  const free = room.windowHeight - room.keyboardHeight - room.topInset - 52 - 44 - 12 - 48;
  return Math.max(1, Math.min(6, Math.floor(free / line))) * line;
}

export const MAX_IMAGE_BYTES = ATTACHMENT_MAX_IMAGE_BYTES;
export const MAX_FILE_BYTES = ATTACHMENT_MAX_FILE_BYTES;

export type PickedLike = { name: string; type: string; size: number; file: File | null };

/** Picked or pasted files as attachments that start uploading at once; one too large or unreadable is listed as failed, so it is
 * said, not dropped. An image shows its own bytes as the thumbnail (hashed here, never a path or a URL). */
export function pendingFromPicked(picked: readonly PickedLike[], stamp = Date.now()): Promise<PendingAttachment[]> {
  return pendingFromPickedFiles(picked, stamp);
}

/** `ERR_ACCESS_DENIED`: the app's `picker` capability is not granted, so the control that needs it is hidden. */
export const denied = (error: unknown) => (error as { code?: string } | null)?.code === "ERR_ACCESS_DENIED";
