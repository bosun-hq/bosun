# Model picker board comparison

PR #308 continuation, 2026-11-26. **Restyle** under #311 and #313. The comparisons use the revised `Desktop-Model-Picker.png` from #312 (`90e9aac`). The older board's subtitle, row descriptions, runtime-version footer, fast-output explanation and multi-sentence confirmation are **superseded by #311**.

The captures named below are generated locally (git-ignored, not committed): `nsh test ModelPicker.test.tsx --target macos` writes `screenshots/model-picker-*.png` and `bun testing/model-picker-comparisons.mjs` builds the `model-picker-compare-*` pairs.

All model names, versions, handoff counts and sample conversation text come from `modelCatalogs.ts` and `ModelPickerApp.tsx`, not production data. The real `NewThreadView`, `ProjectPicker`, `ModelPicker` and `ModelChangeNotice` render the states. The surrounding conversation is a fixture; this does not claim live switching or timeline integration.

| Board state | Design beside native macOS capture |
|---|---|
| New thread | `screenshots/model-picker-compare-1-new-thread.png` |
| Project palette | `screenshots/model-picker-compare-2-project-palette.png` |
| Claude model | `screenshots/model-picker-compare-3-claude-model.png` |
| Codex effort and fast output | `screenshots/model-picker-compare-4-codex-effort-fast.png` |
| Next-turn notice | `screenshots/model-picker-compare-5-next-turn.png` |
| Runtime confirmation | `screenshots/model-picker-compare-6-runtime-confirm.png` |

The revised board windows measure 640×614, 640×546 and 640×411 points. Native captures use those viewports at 2× Retina scale; comparison generation reduces them by exactly 50%. Neither side is stretched. The project list follows authenticated inventory and recent-use ordering. Discovery and registration remain disabled when unavailable, with tooltip reasons, so that palette is shorter than the board's invented discovery examples. Native font rasterization and fixture text differ from the board. Runtime marks retain the board's star/hexagon shapes. While a turn runs, the acknowledged next-turn choice retains the specified “下一轮” prefix.

## Design-system validation

Loaded `skills/design-system/SKILL.md`, references `spacing-layout`, `responsive`, `copy`, `validation-checklist`, and components `README`, `sidebar-navigation`, `input`, `button`, `segmented-control`, `select`, `modal`, `confirmation-dialog`. Reviewed all PR #308 changes in NewThread, ProjectPicker, ModelPicker and Composer. The Composer injection and its 808-point outer / 760-point content width remain unchanged in this continuation.

| Checklist area | Result and evidence |
|---|---|
| Copy and hierarchy | Removed title subtitle and per-row descriptions; models show names with selection/shortcut marks. Project and machine identity share one line. Runtime confirmation has one short context-transfer warning plus actual summary/model values. Empty search offers Clear search; empty model inventory offers one default-model control. No fabricated discovery entries. |
| Tokens | Owned views use semantic classes and `token()` icon colors in both themes; removed the raw NewThread backdrop color and light-only `ink` tints. Coordinator theme commit `3150f9659697805896b51bc293745d86e91d7a04` is cherry-picked as `e06b492`; followup `515b95910bff03985371a69a3b4cb509ec202b58` is cherry-picked as `1eca912`. Final captures include both. The later RuntimeTile-only correction `69fd5ba7f46c84d78e5d0106a76ef606936b9f36` is cherry-picked as `76f3db7`; these picker fixtures do not render RuntimeTile, so their images are unaffected. Modal/sheet dimming uses `overlay`; desktop palettes use `popover`, selected segments use `surface-strong`, and shared buttons receive the coordinator's focus/hover treatment. Shared theme/kit changes remain coordinator-owned. |
| Geometry | Existing board-sized controls, 16-point popover/dialog corners, pill actions and hairline dividers retained. Popover and confirmation widths cap at viewport minus 32 points. Model trigger truncates long labels with the full accessible name/tooltip retained. Below 600 points, project and model choices use sheets; the 640-point desktop board takes precedence over the generic skill's 768-point overlay breakpoint. |
| State behavior | Keyboard model/effort selection, fast-output toggle, per-machine remembered choice, disabled pointer/keyboard actions, failed command retention, confirmation cancellation, and invalidation after catalog/machine/context/summary changes pass. Sheet Escape dismissal was fixed after rendered review showed stacked overlays; layout tests now require the project picker to disappear before opening models. |
| Themes and viewports | All 16 headless cases pass: light/dark × 360, 390, 767, 768, 769, 1024, 1280, 1440. Native captures at requested 1440×900 and 390×600 are 2880×1800 and 780×1200 pixels respectively: these tests reach a true 390-point AppKit content width, not a clamped desktop minimum. Six board cases additionally exercise 411/546/614-point heights. |
| Accessibility checked | Icon controls have accessible names; selected/disabled state is exposed. Keyboard selection, Escape, Enter and cancellation exercised. Local focus fills added to picker controls. No motion added. WCAG contrast calculation from the actual theme surface tokens: title/body/subtitle/description are 18.10/16.87/8.05/4.87 in light, 11.64/10.58/9.23/6.05 in dark; primary labels are 16.87 and 19.71. All exceed 4.5:1. This does not certify every hover, disabled or blended surface. |
| Not fully verified | Physical UIKit safe areas and software keyboard, VoiceOver focus/announcement behavior, 200% text scaling, complete contrast measurements, full 60-character/large-catalog stress matrix, loading screenshots and localization expansion were not verified. Existing shared Button focus/touch sizing, token contrast and app-wide translation behavior remain integration concerns; this is not a claim that every generic checklist item passes. |
| Scope | No manual store, AppShell, Desktop, timeline, enrollment or settings changes. Upstream changes enter only through the requested main merge. No GitHub write or push. |

Native theme/width evidence (running AppKit UI, not static markup):

| View | Light desktop | Dark desktop | Light narrow | Dark narrow |
|---|---|---|---|---|
| New thread | `screenshots/model-picker-validation-light-1440-new.png` | `screenshots/model-picker-validation-dark-1440-new.png` | `screenshots/model-picker-validation-light-390-new.png` | `screenshots/model-picker-validation-dark-390-new.png` |
| Projects | `screenshots/model-picker-validation-light-1440-projects.png` | `screenshots/model-picker-validation-dark-1440-projects.png` | `screenshots/model-picker-validation-light-390-projects.png` | `screenshots/model-picker-validation-dark-390-projects.png` |
| Models | `screenshots/model-picker-validation-light-1440-models.png` | `screenshots/model-picker-validation-dark-1440-models.png` | `screenshots/model-picker-validation-light-390-models.png` | `screenshots/model-picker-validation-dark-390-models.png` |
| Confirmation | `screenshots/model-picker-validation-light-1440-confirm.png` | `screenshots/model-picker-validation-dark-1440-confirm.png` | `screenshots/model-picker-validation-light-390-confirm.png` | `screenshots/model-picker-validation-dark-390-confirm.png` |

## Validation commands

From `apps/client`, with `CARGO_TARGET_DIR=/tmp/bosun-cargo-target`:

- `nsh check .`
- `nsh test Models.test.ts`: 2 tests
- `nsh test ModelPicker.test.tsx`: 20 tests (4 behavior cases and 16 theme/width cases)
- `nsh test Projects.test.ts`: 8 tests
- `nsh test Picker.test.tsx`: 4 tests
- `nsh test LiveProjects.test.tsx`: 2 tests
- `nsh test App.test.tsx`: 23 tests
- `nsh test ModelPicker.test.tsx --filter 'six board states' --target macos`: native interaction plus six screenshots
- `nsh test ModelPicker.test.tsx --filter 'layout light 1440' --target macos`, repeated for dark and 390: four native tests, 16 screenshots
- `bun testing/model-picker-comparisons.mjs`: existing ImageMagick; `COMPARISON_FONT` overrides the installed macOS Arial path
- `git diff --check`

An initial single-test layout sweep exceeded NSH's 30-second test limit. Splitting it into independent theme/width cases resolved that test-harness timeout. NSH reports existing export-documentation and application/status-bar capability warnings. ImageMagick reports an ICC-profile warning on native PNGs; comparisons are generated successfully. The initial montage command needed the installed Arial path explicitly.

Native runs atomically create `/tmp/bosun-ui-appkit.lock`, write an `owner` file with lane/PID/worktree, and release both in `finally`. Normal workspace dependencies were installed with `bun install --frozen-lockfile`; no cross-commit node_modules symlink. No production enrollment or model request was performed.

## Integration boundaries

1. Parent passes the store's `startProjectThread` to `NewThreadView.onStart`. It is called before the draft clears with target, model, text and location; the store owns the optimistic thread and delivery failures. This continuation does not implement that store callback.
2. Project choice restores the most recently used project from authenticated inventory and survives New Thread remounts. Models are remembered per machine for this app session and revalidated against runtime availability and the current catalog. Restart persistence requires an account-scoped encrypted settings repository, not plaintext global preferences.
3. Inventory currently supplies runtime health/login/version but no models, effort, fast output or discovered-project candidates. Live New Thread chooses only an eligible runtime default. Injected catalogs are fixture/integration view models, never protocol fields. Effort/fast controls remain fixture demonstrations until the command contract carries them.
4. Composer accepts an optional injected picker and forwards `nextTurn`. Supply `value` from current-turn settings, `nextTurn` only from acknowledged next-turn settings, and `handoffSummary` from a real preview. Render `ModelChangeNotice` only after acknowledgement. No switch events are fabricated here.
5. Confirmation invalidates when thread/machine identity, source runtime, preview summary or available model/effort/fast options change. Disabled controls block pointer and keyboard actions. Failed selections retain current settings.

Publication stays with the coordinator; this branch is committed locally only.
