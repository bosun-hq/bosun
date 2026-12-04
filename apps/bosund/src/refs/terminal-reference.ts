import { durableMessageText, messageTextSelection, terminalOutput, type TimelineSelection } from "@bosun/protocol";
import { RecordTooLargeError, type ThreadWriter } from "../writer.ts";
import type { ReadAccess } from "./access.ts";
import { RefError, timelineReferenceBody, type LineRange } from "./index.ts";

/** The durable version displayed to the caller, with an optional inclusive, one-based range. */
export type TerminalSelection = { item: string; epoch: number; seq: number; range?: LineRange };

export function appendTerminalReference(
  writer: ThreadWriter, reads: Pick<ReadAccess, "ownedRecord">, selection: TerminalSelection, machine: string, now: number,
  commit?: (ref: string) => void,
): { ref: string } {
  const { item, epoch, seq, range } = selection;
  if (!Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(seq) || seq < 1) {
    throw new RefError("invalid_ref");
  }
  const record = reads.ownedRecord(writer.thread, epoch, seq);
  if (!record || record.kind !== "command" || record.item !== item) throw new RefError("not_found");
  const output = terminalOutput(record);
  if (!output) throw new RefError("unavailable");
  const body = timelineReferenceBody(
    writer.thread, machine, { type: "terminal", text: output.text, ...(range !== undefined && { lines: range }) },
    now, output.truncated, { item, sourceEpoch: epoch, sourceSeq: seq },
  );
  return append(writer, body, commit);
}

export function appendMessageReference(
  writer: ThreadWriter, reads: Pick<ReadAccess, "ownedRecord">,
  input: Extract<TimelineSelection, { type: "message_text" }>, machine: string, now: number,
  commit: (ref: string) => void,
): { ref: string } {
  const { item, sourceEpoch, sourceSeq, selection } = input;
  const record = reads.ownedRecord(writer.thread, sourceEpoch, sourceSeq);
  const text = record?.item === item ? durableMessageText(record) : undefined;
  if (text === undefined) throw new RefError("not_found");
  const snapshot = messageTextSelection(text, selection);
  if (snapshot === undefined) throw new RefError("invalid_range");
  const body = timelineReferenceBody(
    writer.thread, machine, { type: "message_text", text: snapshot }, now, false,
    { item, sourceEpoch, sourceSeq, selection },
  );
  return append(writer, body, commit);
}

function append(writer: ThreadWriter, body: ReturnType<typeof timelineReferenceBody>, commit?: (ref: string) => void) {
  try {
    writer.write(body, commit && (() => commit(body.item)));
  } catch (error) {
    if (error instanceof RecordTooLargeError) throw new RefError("too_large");
    throw error;
  }
  return { ref: body.item };
}
