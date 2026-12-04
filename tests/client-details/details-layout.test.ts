// Where the floating details card sits (#603): the layout decision is pure. The module has no UI imports and
// apps/client is ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import {
  DETAILS_GAP, DETAILS_INSET, DETAILS_RESERVE, DETAILS_WIDTH, detailsAskedKey, detailsMaxHeight, detailsMode, detailsReserve,
  detailsShow, detailsToggle, MIN_THREAD_COLUMN,
} from "../../apps/client/src/data/detailsLayout";

// The thread panel's width at a window width: 280pt sidebar, 12pt margins either side.
const panel = (window: number, sidebar = 280) => window - sidebar - 24;
const mode = (panelWidth: number, open = true, askedThisSession = false) => detailsMode({ open, panelWidth, askedThisSession });

describe("mode", () => {
  test("the card reserves its width plus the inset and a gap, so the column is centred clear of it", () => {
    expect(DETAILS_RESERVE).toBe(DETAILS_WIDTH + DETAILS_INSET + DETAILS_GAP);
    expect(DETAILS_RESERVE).toBe(364);
  });

  test("closed, or not measured yet, is hidden and reserves nothing", () => {
    expect(mode(2000, false)).toBe("hidden");
    expect(detailsReserve(mode(2000, false))).toBe(0);
    // No first-frame flash at a narrow width: an unmeasured panel draws nothing.
    expect(mode(0)).toBe("hidden");
    expect(mode(Number.NaN)).toBe("hidden");
  });

  test("at 1440 and 1280 the column fits beside the open card, asked for or not", () => {
    for (const window of [1440, 1280]) {
      for (const asked of [false, true]) {
        const m = mode(panel(window), true, asked);
        expect(m).toBe("beside");
        expect(panel(window) - detailsReserve(m)).toBeGreaterThanOrEqual(MIN_THREAD_COLUMN);
      }
    }
  });

  test("where the column cannot fit, the card is an overlay only when asked for; a saved open alone is not drawn", () => {
    expect(mode(panel(960), true, true)).toBe("overlay");
    expect(mode(panel(960), true, false)).toBe("hidden");
    expect(detailsReserve("overlay")).toBe(0);
    // With the sidebar collapsed 960 has room again.
    expect(mode(panel(960, 0))).toBe("beside");
    // The right panel docked at 1440.
    expect(mode(panel(1440) - 440 - 12, true, true)).toBe("overlay");
    expect(mode(panel(1440) - 440 - 12, true, false)).toBe("hidden");
  });

  test("the boundary is exact", () => {
    expect(mode(DETAILS_RESERVE + MIN_THREAD_COLUMN)).toBe("beside");
    expect(mode(DETAILS_RESERVE + MIN_THREAD_COLUMN - 1, true, true)).toBe("overlay");
  });
});

describe("toggle", () => {
  test("pressing it closes what is drawn", () => {
    expect(detailsToggle({ shown: true, preference: true })).toEqual({ preference: false, asked: false });
  });

  test("pressing it opens what is not drawn, also a saved open that did not fit (it is not flipped shut)", () => {
    expect(detailsToggle({ shown: false, preference: false })).toEqual({ preference: true, asked: true });
    expect(detailsToggle({ shown: false, preference: true })).toEqual({ preference: true, asked: true });
  });

  test("a press that asks for the card (a limit row's 详情, leaving the diff review) always opens it", () => {
    expect(detailsShow()).toEqual({ preference: true, asked: true });
  });
});

describe("per-thread asking and non-persisting dismissal", () => {
  // The shell keeps `asked` as a record by key; the preference is the thread's own saved flag.
  type State = { asked: Record<string, boolean>; saved: Record<string, boolean> };
  const press = (state: State, thread: string, panelWidth: number, splitOpen = false): State => {
    const key = detailsAskedKey(thread, splitOpen);
    const shown = mode(panelWidth, !!state.saved[thread], !!state.asked[key]) !== "hidden";
    const next = detailsToggle({ shown, preference: !!state.saved[thread] });
    return { asked: { ...state.asked, [key]: next.asked }, saved: { ...state.saved, [thread]: next.preference } };
  };
  const view = (state: State, thread: string, panelWidth: number) =>
    mode(panelWidth, !!state.saved[thread], !!state.asked[detailsAskedKey(thread, false)]);

  test("asking for thread A at an overlay width does not open thread B's saved 'open' by itself", () => {
    const narrow = panel(960);
    let state: State = { asked: {}, saved: { B: true } };
    state = press(state, "A", narrow);
    expect(view(state, "A", narrow)).toBe("overlay");
    expect(view(state, "B", narrow)).toBe("hidden");
    // B's own press shows it; A keeps its own flag.
    state = press(state, "B", narrow);
    expect(view(state, "B", narrow)).toBe("overlay");
    expect(view(state, "A", narrow)).toBe("overlay");
  });

  test("a width that cannot hold the card hides it without rewriting the saved preference, and it returns when there is room", () => {
    const state: State = { asked: {}, saved: { A: true } };
    expect(view(state, "A", panel(1440))).toBe("beside");
    // Hiding the sidebar is the opposite; docking the right panel / narrowing takes the room away.
    expect(view(state, "A", panel(960))).toBe("hidden");
    expect(state.saved.A).toBe(true);
    expect(view(state, "A", panel(1440))).toBe("beside");
  });

  test("a split layout asks separately from the single layout", () => {
    expect(detailsAskedKey("A", false)).not.toBe(detailsAskedKey("A", true));
    expect(detailsAskedKey(null, false)).toBe("");
  });
});

describe("overlay height", () => {
  test("an overlay stops above the composer dock; beside it only the insets are taken", () => {
    expect(detailsMaxHeight({ area: 600, mode: "beside", composerDock: 180 })).toBe(600 - 24);
    expect(detailsMaxHeight({ area: 600, mode: "overlay", composerDock: 180 })).toBe(600 - 24 - 180);
    expect(detailsMaxHeight({ area: 100, mode: "overlay", composerDock: 180 })).toBe(0);
  });
});
