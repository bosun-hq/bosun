// Whether the question card may draw 跳过. Pure and free of nsh, so a root test can run it against the live source.
//
// Skipping is not a signed client command: the contract has `answer` (a reply with the person's picks) and the writer's own
// `cancelled / skipped` resolution when the agent goes on without an answer, but no command that asks for the second. The live
// source therefore has no `answerQuestion`, and a 跳过 press on it was a dead control (the store's call was a no-op). The button is
// drawn only for a source that can skip (a fixture, the demo), never as a control that does nothing.
import type { DataSource } from "./source";

export const canSkipQuestion = (source: Pick<DataSource, "answerQuestion">): boolean => typeof source.answerQuestion === "function";
