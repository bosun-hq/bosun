// Which runtime, model and effort a message, card or run belongs to: the ones in force when it was written, read from the
// ordered, verified records, never from the thread's current setting.
//
// What the log records (docs/protocol.md §3.3, §5.9, §10.3):
//   - the `itm_thread` header is one item that is rewritten in place. The genesis version names the runtime, model and (from
//     the settings protocol on) effort; each accepted `thread_runtime_switch` rewrites it with the new runtime, the next
//     `runtimeEpoch` and the target's resolved settings. A rewrite for another reason (permissions, title) keeps the epoch.
//     The thread's rows keep only its latest version, so the fold keeps the versions that changed the runtime (`HeaderEvent`).
//   - `settings_changed` notices change model/effort inside one runtime, from the next run on (a running turn keeps its values).
//   - A switch is refused while a turn runs (`busy`), so a run never spans two runtimes: an item belongs to the runtime of the
//     last header event before its first appearance. A later edit of the item (its `seq` moves, its first position does not)
//     never moves it.
//   - The `run`, `assistant_message` and `usage` records carry no runtime of their own (usage names its model).
// Anything that sits before every recorded event (a history reached through a snapshot of a thread that has switched, whose earlier
// header versions are not in it) has no label: none, never the current setting.
import type { Runtime } from "./types";

/** A place in the log: the verified record's epoch and seq; `seedOrder` orders items an epoch snapshot carried. */
export type LogPoint = { epoch: number; seq: number; seedOrder?: number };
/** What one run ran with. A missing field is not recorded. */
export type RunLabel = { runtime?: Runtime; model?: string; effort?: string };
/** In force for items whose first appearance is at or after `at`, until the next segment. Ordered by `at`. */
export type RunSegment = RunLabel & { at: LogPoint };
export type RunLabels = readonly RunSegment[];
/** A header version that started a runtime (the genesis, or a switch), kept by the fold. */
export type HeaderEvent = RunSegment & { runtimeEpoch: number };

/** Row positions as the projection keeps them: the latest version, and the first appearance when it moved. */
export type RowPosition = { epoch: number; seq: number; firstEpoch?: number; firstSeq?: number; seedOrder?: number };

const RUNTIMES: Record<string, Runtime> = { claude: "Claude Code", codex: "Codex", dsh: "DSH", agy: "Antigravity" };
const KNOWN: readonly Runtime[] = ["Claude Code", "Codex", "DSH", "Antigravity"];
const START: LogPoint = { epoch: 0, seq: 0 };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const word = (value: unknown) => typeof value === "string" && value ? value : undefined;
const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const point = (value: unknown): LogPoint | undefined => {
  const { epoch, seq, seedOrder } = object(value);
  const e = whole(epoch);
  const s = whole(seq);
  const o = whole(seedOrder);
  return e === undefined || s === undefined ? undefined : { epoch: e, seq: s, ...(o !== undefined && { seedOrder: o }) };
};

export function comparePoints(a: LogPoint, b: LogPoint): number {
  return a.epoch - b.epoch || a.seq - b.seq || (a.seedOrder ?? 0) - (b.seedOrder ?? 0);
}

/** Where an item first appeared: what orders it among the records, and so what runtime it belongs to. */
export function firstPoint(position: RowPosition): LogPoint {
  return { epoch: position.firstEpoch ?? position.epoch, seq: position.firstSeq ?? position.seq,
    ...(position.seedOrder !== undefined && { seedOrder: position.seedOrder }) };
}

/** The runtime a header or record names; an unknown or absent one is not recorded (never "Claude Code" by default). */
export function runtimeOfId(value: unknown): Runtime | undefined {
  return typeof value === "string" ? RUNTIMES[value] : undefined;
}

const compact = (label: { [K in keyof RunLabel]?: RunLabel[K] | undefined }): RunLabel => ({
  ...(label.runtime && { runtime: label.runtime }), ...(label.model && { model: label.model }),
  ...(label.effort && { effort: label.effort }),
});

function eventOf(at: LogPoint, data: Record<string, unknown>): HeaderEvent {
  return { at, runtimeEpoch: whole(data.runtimeEpoch) ?? 0, ...compact({
    runtime: runtimeOfId(data.runtime), model: word(data.model), effort: word(data.effort) }) };
}

/** What the fold keeps of one header version, given what it kept of the earlier ones (`prior` is undefined for a thread whose
 * stored header predates this list: `legacyEvents`). A version only adds an event when it starts a runtime: the first one, or a
 * new epoch or runtime. A header the thread has through an epoch snapshot says nothing about when its epoch began: with epoch 0
 * the runtime never changed, so it covers the whole thread; with a later epoch it applies only from the snapshot on. */
export function foldHeaderEvents(prior: readonly HeaderEvent[], at: LogPoint, data: Record<string, unknown>, seed: boolean): HeaderEvent[] {
  const next = eventOf(seed ? ((whole(data.runtimeEpoch) ?? 0) === 0 ? START : { epoch: at.epoch, seq: at.seq + 1 }) : at, data);
  const last = prior.at(-1);
  if (last && last.runtimeEpoch === next.runtimeEpoch && last.runtime === next.runtime) return [...prior];
  return [...prior, next];
}

/** The events a stored header yields when it was written before the fold kept them: its own version is the only thing known. */
export function legacyEvents(header: unknown, start?: unknown): HeaderEvent[] {
  const record = object(header);
  if (record.item !== "itm_thread" || record.kind !== "thread") return [];
  const data = object(record.data);
  const epoch = whole(data.runtimeEpoch) ?? 0;
  const at = epoch === 0 ? START : point(start);
  return at ? [eventOf(at, data)] : [];
}

/** The events the header row keeps: the ones the fold stored, else what the header alone shows. */
export function storedEvents(header: unknown): HeaderEvent[] {
  const record = object(header);
  if (Array.isArray(record.runtimeEvents)) {
    return record.runtimeEvents.flatMap(value => {
      const { at, runtimeEpoch, runtime, model, effort } = object(value);
      const place = point(at);
      const epoch = whole(runtimeEpoch);
      return place && epoch !== undefined
        ? [{ at: place, runtimeEpoch: epoch, ...compact({ runtime: KNOWN.find(name => name === runtime), model: word(model), effort: word(effort) }) }]
        : [];
    });
  }
  return legacyEvents(header, record.settingsStart);
}

/** The place and the new values of a `settings_changed` notice. */
export type SettingsRow = { at: LogPoint; model?: string; effort?: string };

/** The segments of a thread from its runtime events, its `settings_changed` notices and where its runs started. A notice changes
 * the next run, so it takes effect at the first run that started after it; one with no later run yet is not in effect for anything. */
export function deriveRunLabels(events: readonly HeaderEvent[], settings: readonly SettingsRow[], runStarts: readonly LogPoint[]): RunLabels {
  const starts = [...runStarts].sort(comparePoints);
  const changes: { at: LogPoint; order: number; event?: HeaderEvent; settings?: SettingsRow }[] = events.map(event => ({ at: event.at, order: 0, event }));
  for (const row of [...settings].sort((a, b) => comparePoints(a.at, b.at))) {
    const run = starts.find(start => comparePoints(start, row.at) > 0);
    // A switch between the change and the run rewrites the header with the target's own resolved settings: the change was for the
    // runtime that left, and never reaches the run (as `summarize` ignores a notice of an earlier epoch).
    if (run && !events.some(event => comparePoints(event.at, row.at) > 0 && comparePoints(event.at, run) <= 0)) {
      changes.push({ at: run, order: 1, settings: row });
    }
  }
  changes.sort((a, b) => comparePoints(a.at, b.at) || a.order - b.order);
  const out: RunSegment[] = [];
  let now: RunLabel = {};
  for (const change of changes) {
    if (change.event) now = compact(change.event);
    else if (now.runtime && change.settings) {
      const { model, effort } = change.settings;
      now = compact({ runtime: now.runtime, model: model ?? now.model, effort: effort ?? now.effort });
    } else continue;
    out.push({ at: change.at, ...now });
  }
  return out;
}

/** The label in force where an item first appeared. No position or no segment before it is no label. */
export function labelAt(labels: RunLabels | undefined, at: LogPoint | undefined): RunLabel {
  if (!labels?.length || !at) return {};
  let found: RunSegment | undefined;
  for (const segment of labels) {
    if (comparePoints(segment.at, at) <= 0) found = segment;
    else break;
  }
  if (!found) return {};
  const { at: _at, ...label } = found;
  return label;
}

/** The labels a thread's records give: `rows` are every item with its position, `header` the stored `itm_thread` row JSON. */
export function runLabelsOf(
  header: unknown,
  rows: Iterable<{ item: { kind: string; status?: string; data: Record<string, unknown> }; position: RowPosition }>,
): RunLabels {
  const settings: SettingsRow[] = [];
  const runStarts: LogPoint[] = [];
  for (const { item, position } of rows) {
    if (item.kind === "run") runStarts.push(firstPoint(position));
    else if (item.kind === "notice" && item.status === "completed" && item.data.code === "settings_changed") {
      settings.push({ at: firstPoint(position), ...compact({ model: word(item.data.model), effort: word(item.data.effort) }) });
    }
  }
  return deriveRunLabels(storedEvents(header), settings, runStarts);
}
