import { useEffect, useRef } from "react";
import {
  answerReplacement,
  replacementQuestions,
  replacementUpdates,
  type BosunDataSource,
  type MachineId,
  type ReplacementQuestion,
} from "@bosun/client-core";
import { hiddenMachines, replacementsOf } from "./machine-roster.ts";
import { useStoredState } from "../components/useStoredState.ts";

const RETRY_MS = 15_000;
/** Two clients that see different things must not go on correcting each other. */
const MAX_WRITES = 5;

/** Writes down which old enrollments were replaced, so that every client of the account knows. */
export function useReplacementSync(source: BosunDataSource | null): void {
  const state = useRef<{ source?: BosunDataSource; busy: boolean; retryAt: number; writes: Map<MachineId, number> }>({ busy: false, retryAt: 0, writes: new Map() });
  // After every render: the page draws again whenever the machines or the connection change.
  useEffect(() => {
    const at = state.current;
    if (at.source !== source) state.current = { ...(source && { source }), busy: false, retryAt: 0, writes: new Map() };
    const now = state.current;
    if (!source?.replaceMachines || !source.canReplaceMachines?.() || now.busy || Date.now() < now.retryAt) return;
    const changes = replacementUpdates(source.machines(), replacementsOf(source));
    for (const id of changes.keys()) if ((now.writes.get(id) ?? 0) >= MAX_WRITES) changes.delete(id);
    if (changes.size === 0) return;
    for (const id of changes.keys()) now.writes.set(id, (now.writes.get(id) ?? 0) + 1);
    now.busy = true;
    source.replaceMachines(changes)
      .catch(() => { now.retryAt = Date.now() + RETRY_MS; })
      .finally(() => { now.busy = false; });
  });
}

const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string");

/** What only the person can tell. One that was put off is still asked on the page of the machine. */
export function useReplacementQuestions(source: BosunDataSource): { all: ReplacementQuestion[]; asked: ReplacementQuestion[]; later: (question: ReplacementQuestion) => void } {
  const [put, setPut] = useStoredState<string[]>("bosun.web.replacement-questions-later.v1", [], isIds);
  const key = ({ old, now }: ReplacementQuestion) => `${old.id}:${now.id}`;
  const all = source.canReplaceMachines?.() ? replacementQuestions(source.machines(), replacementsOf(source), hiddenMachines(source)) : [];
  return {
    all,
    asked: all.filter(question => !put.includes(key(question))),
    later: question => setPut([...put.slice(-50), key(question)]),
  };
}

export const answerQuestion = (source: BosunDataSource, old: MachineId, now: MachineId, same: boolean): Promise<void> =>
  source.replaceMachines!(answerReplacement(old, now, same, replacementsOf(source)));
