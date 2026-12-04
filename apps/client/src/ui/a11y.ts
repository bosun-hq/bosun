// How a labelled view meets assistive technology (nsh.dev/docs/accessibility, "Grouping and hiding").
//
// What nsh documents: an `accessibilityLabel` is "what screen readers read, instead of the texts inside"; `accessible` makes
// a view one element whose children are not exposed separately; a view with a press handler is an element by default; and
// the label of a view with a container role ("list", "listbox", "group", "toolbar", "radiogroup", "tablist", "navigation",
// "region", "dialog") only names it, the elements inside are still reached one by one. A card named "需要你批准" with no
// container role is therefore read as that one name, and its machine, project, instructions and buttons are not reached.
// (The symptom was measured on the installed v12 by the coordinator; the cause is reasoned from these documented rules; the
// fix has not been confirmed on a native tree yet.)
//
// So a labelled view with text or controls inside is one of two things, and `tests/client-a11y/labelled-views.test.ts`
// fails any other:
// - `asGroup`: a container. The label only NAMES it. Spread it: `<View {...asGroup} accessibilityLabel="…">`. It never takes a
//   press (put the press on a child that is not the container, or use a raw touch handler: `onTouchStart` is not a press).
// - `accessible`: a row or a figure that reads as one sentence ("Claude Code，¥12.30，3 次会话"), its label saying all of it;
//   the texts and glyphs inside are drawn but not read twice. Never a button or a toggle inside one, and set it only where
//   there is a label.
export const asGroup = { role: "group" } as const;

/** The lines of a request. `JSON.stringify(input, null, 2)` writes one item a line; a request in one line is one text. */
export const rawLines = (raw: string): string[] => raw.split(/\r?\n/);
