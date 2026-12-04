// Which steps of an opened run are mounted (#302, a run of dozens of calls like Codex's expanded list). A run of 12 steps or
// fewer shows them all. A longer one shows its newest 8 and every failed and still-running step, in order; the steps in
// between are a `前面 N 步` line (before the first shown step) or a `中间 N 步` line (between two shown steps) that reveals
// 50 at a time, the 50 nearest the shown rows after it, so the line always stands at the older end of what is still hidden.
// A run that opened by itself because a step failed shows only the failed steps and the one before each (for context) until the
// reader asks for the rest. At most 50 failed and running steps are pinned (running first, then failed, newest first); a
// `还有 N 个失败/运行中` line shows 50 more a press, so a run of 200 failed calls mounts 50 and its window, not 200. Rows that are not shown are not mounted. Pure and derived from the steps and a small state the
// store keeps per run (`shown`, `from`, `all`), so it survives the row being recycled; the same state always gives the same
// ids and line keys, which is what keyed rendering needs. Nothing here is logged.

/** The keys of the window's state in the store's card state of a run. A call's own open state is keyed by its id, so these
 * carry a prefix a call id never has. `jump` and `open` remember the jump or search hit already handled (once per jump). */
export const WINDOW_CARD = { shown: "win:shown", from: "win:from", all: "win:all", pins: "win:pins", jump: "win:jump", open: "win:open" } as const;
/** What shutting a run forgets of its window. */
export const WINDOW_RESET: Record<string, undefined> = { [WINDOW_CARD.shown]: undefined, [WINDOW_CARD.from]: undefined, [WINDOW_CARD.all]: undefined, [WINDOW_CARD.pins]: undefined };

/** A run of this many steps or fewer shows them all. */
export const WINDOW_LIMIT = 12;
/** The newest steps a longer run shows. */
export const WINDOW_TAIL = 8;
/** How many hidden steps one press on a line shows. */
export const WINDOW_REVEAL = 50;

/** The most steps a held newest block (the reader is away from the end) keeps mounted; beyond it the block slides again and the
 * steps it leaves behind become a 中间 line. */
export const HELD_MAX = 200;
/** The most failed and running steps pinned at once; a press on the pins line adds this many. */
export const PIN_CAP = 50;

/** What the window needs to know of a step: failed and running ones are never hidden. */
export type WindowStep = { id: string; failed: boolean; running: boolean };

export type WindowState = {
  /** Steps brought into view by a reveal or a search (ids, any order). */
  readonly shown?: readonly string[];
  /** The first step of the newest block, held while the reader is not at the end so a step that arrives is added below the
   * rows being read and the block does not slide away from them. Absent: the newest `WINDOW_TAIL` steps. */
  readonly from?: string;
  /** The reader asked for the whole run (a run that opened by itself on a failure no longer shows only its failures). */
  readonly all?: boolean;
  /** Pinned steps allowed beyond the first `PIN_CAP`, in multiples of it (each press on the pins line adds one). */
  readonly pins?: number;
};

/** The hidden steps between two shown rows (or before the first one) as one line. */
export type WindowLine = {
  /** The first hidden step of the gap; steps are revealed from the gap's newer end, so the key survives each reveal. */
  key: string;
  kind: "front" | "middle";
  hidden: number;
  /** The shown step the line stands before. */
  before: string;
};

export type WindowView = {
  /** `all`: every step. `window`: the newest block, the failed and running ones and what was revealed. `failures`: only the
   * failed steps with one before each, and what was revealed. */
  mode: "all" | "window" | "failures";
  total: number;
  /** The shown steps, in order. */
  ids: string[];
  /** The gaps, in order; none in `failures` (its one control is 查看全部). */
  lines: WindowLine[];
  hidden: number;
  /** Failed (and, in `window`, running) steps that are not shown only because `PIN_CAP` is reached. */
  pinsHidden: number;
};

/** The index the newest block starts at. */
function tailStart(steps: readonly WindowStep[], state: WindowState): number {
  const base = steps.length - WINDOW_TAIL;
  const held = state.from === undefined ? -1 : steps.findIndex(step => step.id === state.from);
  return held >= 0 ? Math.max(Math.min(held, base), steps.length - HELD_MAX) : base;
}

/**
 * The window of a run. `auto`: the run opened by itself because a step failed and the reader has not chosen yet; only then
 * (and until `all`) is it the failures-only view.
 */
export function windowOf(steps: readonly WindowStep[], state: WindowState = {}, auto = false): WindowView {
  const total = steps.length;
  if (total <= WINDOW_LIMIT) return { mode: "all", total, ids: steps.map(step => step.id), lines: [], hidden: 0, pinsHidden: 0 };
  const shown = new Set(state.shown);
  const failures = auto && !state.all;
  const visible: boolean[] = steps.map(() => false);
  steps.forEach((step, index) => { if (shown.has(step.id)) visible[index] = true; });
  if (!failures) {
    const from = tailStart(steps, state);
    steps.forEach((_, index) => { if (index >= from) visible[index] = true; });
  }
  // The pinned steps that are not shown anyway: running ones first, then failed ones, the newest first; only `cap` of them.
  const candidates = steps.flatMap((step, index) => !visible[index] && (step.failed || (!failures && step.running)) ? [index] : []);
  const rank = (index: number) => steps[index]!.running ? 0 : 1;
  candidates.sort((a, b) => rank(a) - rank(b) || b - a);
  const cap = PIN_CAP + (state.pins ?? 0);
  for (const index of candidates.slice(0, cap)) {
    visible[index] = true;
    if (failures && index > 0) visible[index - 1] = true;
  }
  // The failures-only view also shows the newest running step (one row), so a live run's progress is not hidden.
  if (failures) {
    const running = steps.findLastIndex(step => step.running);
    if (running >= 0) visible[running] = true;
  }
  // Counted after the context lines: a failed step shown as another one's "step before" is not hidden.
  const pinsHidden = candidates.filter(index => !visible[index]).length;
  const ids: string[] = [];
  const lines: WindowLine[] = [];
  let gap = -1;
  steps.forEach((step, index) => {
    if (!visible[index]) {
      if (gap < 0) gap = index;
      return;
    }
    if (gap >= 0 && !failures) lines.push({ key: steps[gap]!.id, kind: gap === 0 ? "front" : "middle", hidden: index - gap, before: step.id });
    gap = -1;
    ids.push(step.id);
  });
  return { mode: failures ? "failures" : "window", total, ids, lines, hidden: total - ids.length, pinsHidden };
}

/** A press on the line `key`: its next `WINDOW_REVEAL` hidden steps (the ones nearest the rows after it) are shown. */
export function reveal(steps: readonly WindowStep[], state: WindowState, key: string, auto = false): WindowState {
  const view = windowOf(steps, state, auto);
  const line = view.lines.find(candidate => candidate.key === key);
  if (!line) return state;
  const start = steps.findIndex(step => step.id === key);
  const end = steps.findIndex(step => step.id === line.before);
  if (start < 0 || end < start) return state;
  const take = steps.slice(Math.max(start, end - WINDOW_REVEAL), end).map(step => step.id);
  return { ...state, shown: [...(state.shown ?? []), ...take] };
}

/** A step that is not shown and must be (a search hit, a jump to it): the window is extended to include it, and nothing else. */
export function revealStep(steps: readonly WindowStep[], state: WindowState, id: string, auto = false): WindowState {
  if (!steps.some(step => step.id === id) || windowOf(steps, state, auto).ids.includes(id)) return state;
  return { ...state, shown: [...(state.shown ?? []), id] };
}

/** The reader is not at the end: the newest block stops sliding and a step that arrives is added to it. */
export function holdTail(steps: readonly WindowStep[], state: WindowState): WindowState {
  if (state.from !== undefined || !steps.length) return state;
  // A run of 12 or fewer shows everything: hold its first step, so the 13th arriving grows the block instead of hiding rows.
  if (steps.length <= WINDOW_LIMIT) return { ...state, from: steps[0]!.id };
  return { ...state, from: steps[Math.max(tailStart(steps, state), 0)]!.id };
}

/** The reader is at the end again: the newest block follows it. */
export function followTail(state: WindowState): WindowState {
  if (state.from === undefined) return state;
  const { from: _from, ...rest } = state;
  return rest;
}

/** A press on the pins line: another `PIN_CAP` failed and running steps are pinned. */
export const revealPins = (state: WindowState): WindowState => ({ ...state, pins: (state.pins ?? 0) + PIN_CAP });

/** 查看全部: the failures-only view of a run that opened by itself gives way to the whole window. */
export const showAll = (state: WindowState): WindowState => state.all ? state : { ...state, all: true };

/** The pins line: `还有 12 个失败/运行中` (only failures are pinned in the failures-only view). */
export const pinsText = (view: Pick<WindowView, "mode" | "pinsHidden">) => `还有 ${view.pinsHidden} 个${view.mode === "failures" ? "失败" : "失败/运行中"}`;

/** What a press on the pins line does, for assistive technology. */
export function pinsLabel(view: Pick<WindowView, "mode" | "pinsHidden">): string {
  const now = Math.min(view.pinsHidden, PIN_CAP);
  return `${pinsText(view)}，显示其中 ${now} 个`;
}

/** The line's words (the board's): `前面 12 步`, `中间 40 步`. */
export const lineText = (line: Pick<WindowLine, "kind" | "hidden">) => `${line.kind === "front" ? "前面" : "中间"} ${line.hidden} 步`;

/** What a press on the line does, for assistive technology: how many it shows now and how many stay hidden. */
export function lineLabel(line: Pick<WindowLine, "kind" | "hidden">): string {
  const now = Math.min(line.hidden, WINDOW_REVEAL);
  const where = line.kind === "front" ? "前面" : "中间";
  return line.hidden > now ? `显示${where}的 ${now} 步，还有 ${line.hidden - now} 步没有显示` : `显示${where}的 ${now} 步`;
}

/** The list's label for assistive technology: the real total and what is shown of it. */
export function windowLabel(view: Pick<WindowView, "mode" | "total" | "ids">): string {
  return view.mode === "all" || view.ids.length === view.total ? `步骤列表，共 ${view.total} 步` : `步骤列表，共 ${view.total} 步，显示其中 ${view.ids.length} 步`;
}
