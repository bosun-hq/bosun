import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import { signal } from "nsh";
import {
  currentIncomingTask, incomingAttemptKey, incomingReviewKey, type IncomingTask, type IncomingTaskFocus, type IncomingTaskSource,
  type TaskDecision, type TaskDecisionResult,
} from "./data/incoming-tasks";

type Submission = { reviewKey: string; status: "sending" | TaskDecisionResult };
const reviewDigest = (request: IncomingTask) => b64u(sha256(new TextEncoder().encode(incomingReviewKey(request))));

export function createIncomingTaskStore(adapter: IncomingTaskSource, access: {
  online: () => boolean;
  readOnly: () => boolean;
  viewing: (request: IncomingTask) => boolean;
  focus?: () => IncomingTaskFocus | null;
}) {
  const entries = signal(adapter.snapshot());
  const submissions = signal<ReadonlyMap<string, Submission>>(new Map());
  const submission = (request: IncomingTask) => submissions().get(incomingAttemptKey(request));
  const status = (request: IncomingTask) => {
    const value = submission(request);
    return value?.reviewKey === reviewDigest(request) ? value.status : undefined;
  };
  const canSubmit = (request: IncomingTask, entry: ReturnType<typeof currentIncomingTask>) => {
    const previous = submission(request);
    const retryable = !previous || previous.status === "not_sent" ||
      (previous.status === "stale" && previous.reviewKey !== reviewDigest(request));
    const focus = access.focus?.();
    return !request.unsupportedProfile && (!focus || adapter.focusReady?.(focus) !== false) && access.viewing(request) && !access.readOnly() && access.online() && entry?.availability === "ready" &&
      retryable;
  };

  return {
    entries,
    refresh: () => entries.set(adapter.snapshot()),
    status,
    availability(request: IncomingTask) {
      const entry = currentIncomingTask(entries(), request);
      return {
        ready: canSubmit(request, entry),
        remember: !request.unsupportedProfile && entry?.canRemember === true,
      };
    },
    async decide(request: IncomingTask, decision: TaskDecision, remember: boolean) {
      const current = currentIncomingTask(adapter.snapshot(), request);
      if (!current || !canSubmit(request, current) || (remember && (!current.canRemember || request.profile !== undefined))) return;
      const key = incomingAttemptKey(request);
      const reviewKey = reviewDigest(request);
      const setStatus = (status: Submission["status"]) =>
        submissions.update(values => new Map(values).set(key, { reviewKey, status }));
      setStatus("sending");
      try {
        const focus = access.focus?.();
        setStatus(await adapter.decide({ request: { ...request }, decision, remember, ...(focus && {
          focus,
          stillViewing: () => access.focus?.() === focus && access.viewing(request),
        }) }));
      } catch {
        // An ambiguous delivery must never turn into a second decision or a policy write.
        setStatus("unknown");
      }
    },
  };
}
