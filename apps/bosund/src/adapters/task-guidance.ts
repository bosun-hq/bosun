const orchestrationBlock = `Bosun orchestration v1
Follow system instructions and the user's explicit directions before this guidance.
Child completion wakes you. Yield and do not poll.
A child must not spawn another task.
Keep secrets out of task text and schemas.
A failed check is a result. Report it with the outcome.
If you are the parent, fix small findings yourself.
`;

/** Leave the entire task catalog detached if the daemon block cannot fit. */
export function taskGuidance(): string | undefined {
  return Buffer.byteLength(orchestrationBlock, "utf8") <= 2_048 ? orchestrationBlock : undefined;
}

/** Resume can inherit a previously composed block. Always put one version last. */
export function appendTaskGuidance(existing: string | undefined, guidance: string): string {
  const preceding = existing?.endsWith(guidance) ? existing.slice(0, -guidance.length).replace(/\n\n$/, "") : existing;
  return preceding ? preceding + "\n\n" + guidance : guidance;
}
