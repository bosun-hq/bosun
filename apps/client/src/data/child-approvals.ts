// Which threads are read-only, and the one thing a read-only child session may still decide: its own pending approval or plan
// review (docs/protocol.md §8; hard rules 3 and 4). Pure TypeScript with no UI imports, so the root `bun test` covers the table
// (tests/client-subagents/child-approvals.test.ts); the store reads it and nothing else decides it.
import { isImported } from "./t3";
import type { ThreadSummary } from "./types";

type SourceFlags = { readOnly?: boolean | undefined; readOnlySubtasks?: boolean | undefined; canDecideChildApproval?: boolean | undefined };
type Shown = Pick<ThreadSummary, "parentThreadId" | "writerRevoked" | "imported"> | null | undefined;

/** A verified child session of a source that holds its children read-only. */
export const readOnlyChildOf = (source: SourceFlags, summary: Shown): boolean => !!source.readOnlySubtasks && !!summary?.parentThreadId;

/** The thread takes no command: a read-only source, a child session, a revoked writer, or imported history. */
export const threadReadOnly = (source: SourceFlags, summary: Shown): boolean =>
  !!source.readOnly || readOnlyChildOf(source, summary) || !!summary?.writerRevoked || isImported(summary);

/** A read-only child that decides its own approvals and plan reviews: the source says it can, the child is a child (not
 * another read-only thread), it is not imported history, and its writer is not revoked (nobody could sign for it). */
export const childApprovalsDecidable = (source: SourceFlags, summary: Shown): boolean =>
  readOnlyChildOf(source, summary) && source.canDecideChildApproval === true && !source.readOnly &&
  !summary?.writerRevoked && !isImported(summary);

/** An approval or plan card of this thread is historical when the thread is read-only and cannot decide its own requests.
 * Signed question and waiting secret decisions have their own gates. */
export const approvalReadOnlyOf = (source: SourceFlags, summary: Shown): boolean =>
  threadReadOnly(source, summary) && !childApprovalsDecidable(source, summary);
