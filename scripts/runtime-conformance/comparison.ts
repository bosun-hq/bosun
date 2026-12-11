export type Invocation = {
  name: string;
  kind: string;
  asked: boolean;
  reported: boolean;
};

export function signature(invocations: Iterable<Invocation>) {
  const counts = new Map<string, [number, number]>();
  for (const call of invocations) {
    if (!call.asked && !call.reported) continue;
    const key = JSON.stringify([call.name, call.kind]);
    const pair = counts.get(key) ?? [0, 0];
    pair[call.asked ? 0 : 1]++;
    counts.set(key, pair);
  }
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, [asked, unasked]]) => {
    const [name, kind] = JSON.parse(key) as [string, string];
    return { name, kind, asked, unasked };
  });
}

export async function compare<T extends { signature: ReturnType<typeof signature> }>(
  run: (form: boolean) => Promise<T>,
) {
  const profiles = { empty: [] as T[], form: [] as T[] };
  let rounds = 0;
  let equal = false;
  let emptyOnly: string[] = [];
  let formOnly: string[] = [];
  let variability = { empty: 0, form: 0 };
  while (++rounds <= 3) {
    for (let i = 0; i < 3; i++) {
      profiles.empty.push(await run(false));
      profiles.form.push(await run(true));
    }
    const empty = new Set(profiles.empty.map(run => JSON.stringify(run.signature)));
    const form = new Set(profiles.form.map(run => JSON.stringify(run.signature)));
    emptyOnly = [...empty].filter(value => !form.has(value));
    formOnly = [...form].filter(value => !empty.has(value));
    variability = { empty: empty.size, form: form.size };
    equal = !emptyOnly.length && !formOnly.length;
    if (equal || rounds === 3) break;
  }
  return { rounds, equal, variability, emptyOnly, formOnly, profiles };
}
