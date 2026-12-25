import { useEffect, useReducer, useState } from "react";
import type { BosunDataSource, PermissionMode, ThreadSummary } from "@bosun/client-core";

/** `waiting`: the machine takes no new mode while the thread works, so it is asked again after that. */
interface ModeRequest {
  mode: PermissionMode;
  from: PermissionMode;
  state: "sending" | "waiting" | "applied";
}

/** Outlives the view of a thread, so that a mode that waits is still sent after the user looked at another one. */
const requests = new Map<string, ModeRequest>();

const isQuiet = (thread: ThreadSummary | undefined) => thread !== undefined && !thread.running && thread.waiting.length === 0;

/** The mode that the user asked for and the thread does not report yet. */
export function useModeRequest(source: BosunDataSource, thread: ThreadSummary | undefined) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const id = thread?.id;
  const reported = thread?.location.permissionMode;
  const quiet = isQuiet(thread);
  const [failed, setFailed] = useState(false);
  const kept = id === undefined ? undefined : requests.get(id);
  const request = kept?.from === reported ? kept : undefined;

  const send = async (mode: PermissionMode) => {
    if (!thread || !reported) return;
    const next: ModeRequest = { mode, from: reported, state: "sending" };
    requests.set(thread.id, next);
    setFailed(false);
    redraw();
    try {
      await source.setThreadPermissionMode(thread.id, mode);
      next.state = "applied";
    } catch (error) {
      // While it works, "busy" is only a matter of time.
      if ((error as { code?: unknown } | null)?.code === "busy" && !isQuiet(source.thread(thread.id)?.summary)) next.state = "waiting";
      else {
        if (requests.get(thread.id) === next) requests.delete(thread.id);
        throw error;
      }
    } finally {
      redraw();
    }
  };

  useEffect(() => {
    if (id && kept && !request) requests.delete(id);
  }, [id, kept, request]);

  const waitingFor = request?.state === "waiting" ? request.mode : undefined;
  useEffect(() => {
    if (quiet && waitingFor) send(waitingFor).catch(() => setFailed(true));
  }, [id, quiet, waitingFor]);

  return {
    /** What the thread runs in, as far as anyone knows. */
    mode: request?.state === "applied" ? request.mode : reported,
    pending: request && request.state !== "applied" ? request.mode : undefined,
    /** The thread stopped, but took no other mode. */
    failed,
    send,
  };
}
