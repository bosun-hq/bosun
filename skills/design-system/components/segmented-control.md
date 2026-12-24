# Segmented control

Picks one value from 2–5 short, visible peer options (a mode, period, view or sort order) and updates the content in place.

## When to use

| Need | Use |
|---|---|
| One value from 2–5 short options, always visible | Segmented control |
| Each option owns a separate panel of content with its own URL | Tabs |
| More than 5 options or long labels | Select |
| Options that need descriptions | Radio group or option cards |
| An on/off setting | Switch |

## Anatomy

1. **Shell (capsule rail)**: compact full-pill track (`border-radius: 999px`, `padding: 3px`, `1px solid var(--hairline)`, `background: var(--fill-weak)`, `width: fit-content` by default; `display: flex; width: 100%` for `fullWidth`, or `display: grid; width: 100%` for `equal`).
2. **Items**: centered capsule segments (`border-radius: 999px`, transparent background) holding text, optional leading icon, and optional plain tabular count.
3. **Gliding indicator**: ONE absolutely positioned raised full-capsule pill (`top: 3px; bottom: 3px; left: 0; border-radius: 999px; background: var(--surface-strong); box-shadow: 0 1px 2px var(--segment-shadow), 0 0 0 0.5px var(--hairline)`) positioned with `transform: translate3d(left, 0, 0)` and `width` matched to the active item.
4. **Count** (optional): a plain tabular number (`11px`, `500`, `text-helper` inactive / `text-description` active) after the label.

Always reuse the single shared `SegmentedControl` primitive (`apps/web/src/components/Primitives.tsx`) across every horizontal switcher and tab bar on desktop and mobile. Never build bespoke tab strips or boxy track variants.

## Sizes

| Size | Shell `min-height` | Actual outer height | Shell padding + border | Item `min-height` | Item padding x | Shell / Indicator radius | Font | Gap |
|---|---|---|---|---|---|---|---|---|
| `xs` (compact dense: sidebar, right split pane) | 28px | 30px (`22 + 8`) | 3px padding + 1px border (8px vertical) | 22px | 8px | `999px` / `999px` | 11.5px, 500 | 4px |
| `sm` (default toolbar & desktop tabs) | 32px | 34px (`26 + 8`) | 3px padding + 1px border (8px vertical) | 26px | 10px | `999px` / `999px` | 12.5px, 500 | 4px |
| `md` (standard controls) | 36px | 36px (`28 + 8`) | 3px padding + 1px border (8px vertical) | 28px | 11px | `999px` / `999px` | 13px, 500 | 5px |
| `touch` (mobile / touch rail) | 36px (fixed `height: 36px`, `margin: 4px 0`) | 36px visual rail | 3px padding + 1px border (8px vertical -> 28px inner box) | 44px hit button (`margin: -8px 0`, vertically centered with 0px offset) | 12px (`6px` in `equal` grid) | `999px` / `999px` | 12.5–13px, 500 | 4–5px |

- **Outer height vs `min-height` math**: `.segmented` uses `padding: 3px` + `border: 1px solid var(--hairline)` (`8px` vertical chrome total). On non-touch rails (`xs`/`sm`/`md`), `min-height` sets the floor while `item min-height + 8px` determines the rendered outer height (`xs`: `22 + 8 = 30px`, `sm`: `26 + 8 = 34px`, `md`: `28 + 8 = 36px`). Keep the verified CSS untouched and budget `30 / 34 / 36px` in surrounding toolbars.

- **Touch alignment math**: the `36px` touch rail has `3px` padding + `1px` border on top and bottom (`28px` content box). Giving `.segmented--touch .segmented__btn` `height: 44px; min-height: 44px; margin: -8px 0` yields `(44 - 28) / 2 = 8px`, centering the `44px` touch target mathematically at `0px` vertical offset inside the `36px` capsule rail without inflating the visual track height.
- **Distribution**: `width: fit-content` hugging content by default. Use `equal` (`display: grid; grid-template-columns: repeat(N, minmax(0, 1fr))`) when 4–5 segments must all stay visible on narrow phones (`320–430px`), pairing with `hideCountsWhenTight` to hide secondary counts at `<= 400px`. Use `scrollable` when an intrinsically sized rail may overflow horizontally.
- **Fallback (SSR / pre-measurement)**: before `offsetWidth > 0`, `.segmented--fallback .segmented__btn--active` paints the exact `surface-strong` raised capsule directly so initial paint never appears unselected.

## States

| State | Item text / icon | Item background |
|---|---|---|
| Default | `text-description` (`500`) | transparent |
| Hover | `text-subtitle` | transparent |
| Pressed | `text-title` | transparent |
| Selected | `text-title` (`600`) | Gliding capsule indicator: `surface-strong` with `0 1px 2px var(--segment-shadow), 0 0 0 0.5px var(--hairline)` |
| Focus-visible | unchanged | Clean focus ring (`box-shadow: 0 0 0 2px var(--composer-focus-ring)`), no native blue rectangle |
| Disabled item | `opacity: 0.45`, `cursor: not-allowed` | transparent |
| Selected + disabled | `opacity: 0.45` | Indicator stays |

Shell: `fill-weak` background, `1px solid var(--hairline)`, `border-radius: 999px`, `isolation: isolate`.

## Motion, Initial Render, Resize & Reduced Motion

- **Active value transition**: the raised capsule indicator glides smoothly to the new segment while adapting width over `205ms cubic-bezier(0.22, 1, 0.36, 1)` (`transform` and `width` transitions only; no spring, bounce, or overshoot). Text color transitions over `160ms var(--ease-out)`.
- **Instant positioning (no fly-in or mid-flight cancellation)**:
  - On **first paint**, **resize**, **orientation change**, **font load (`document.fonts.ready`)**, **scroll**, or **label/count width change**, position the indicator immediately (`data-animate="false"`, `transition: none`).
  - Keep the measurement callback and `ResizeObserver` / `document.fonts.ready` subscriptions **stable across selection changes** (store active value in a ref) and ignore callbacks when `(left, width)` is unchanged — never rebind observers on selection, which cancels an in-flight glide.
- **Reduced motion**: under `@media (prefers-reduced-motion: reduce)`, both CSS (`transition: none !important`) and JS (`data-animate="false"`) disable glide motion completely; changes remain instantaneous and clear.

## Behavior

- Works with either `role="tablist"` (`role="tab"`, `aria-selected`) for horizontal view/category tabs or `role="radiogroup"` (`role="radio"`, `aria-checked`) for mutually exclusive option/filter switchers.
- **Keyboard**: roving `tabIndex` (`0` on the selected item, `-1` on others); `ArrowLeft` / `ArrowRight` move and activate (wrapping at the ends); `Home` / `End` jump to first / last enabled item; `Tab` moves focus into/out of the rail. Disabled items are skipped.
- Changes apply immediately in place; no Apply button.
- Labels never wrap onto two lines. Keep option order stable.

## Accessibility

- Provide a descriptive `aria-label` on the rail (`role="tablist"` or `role="radiogroup"`).
- Indicator is strictly decorative (`aria-hidden="true"`, `pointer-events: none`).
- Selection is communicated by both the raised `surface-strong` capsule and stronger `text-title` contrast, never color alone.
- Selected `text-title` on `surface-strong` and inactive `text-description` on `fill-weak` must pass contrast in both light and dark themes.
- Touch targets meet `>= 44px` height on touch surfaces via the `touch` prop without increasing visual track bulk.

## Regression Coverage

Every change touching `SegmentedControl` or its CSS must verify:
1. Instant first paint (`data-animate="false"`) and smooth active-value glide (`data-animate="true"`) with width adaptation.
2. Stabilized `ResizeObserver` (selection change does not re-instantiate observers; unchanged-geometry observer ticks mid-glide do not cancel `data-animate="true"`).
3. Instant re-sync (`data-animate="false"`) when dynamic counts or container width change.
4. `prefers-reduced-motion: reduce` keeps `data-animate="false"` and disables CSS indicator transitions.
5. Keyboard `ArrowLeft` / `ArrowRight` / `Home` / `End` + roving `tabIndex`.
6. Narrow phone widths (`320`, `375`, `430px`) keep all equal segments visible without horizontal overflow and keep `44px` touch alignment exact.

## Do / Don't

**Do**
- Reuse the single shared `SegmentedControl` primitive for every horizontal in-content tab strip and segmented switcher.
- Use short, parallel labels ("全部 / 会话 / 消息 / 产物 / 项目", "列表 / 编排图", "24h / 7d / 30d / 90d").
- Render counts as plain tabular numbers (`tabular-nums`).

**Don't**
- Introduce boxy/soft-rounded (`8px/6px` or `10px/8px`) tab tracks, underline tabs, or one-off CSS tab variants.
- Use `primary` or brand `accent` fills, gradients, or colored count pills inside segments.
- Rebind `ResizeObserver` or `document.fonts.ready` on active selection changes.
- Shrink touch targets below 44px on mobile or inflate the visual capsule height to achieve touch targets.

## Example

```html
<div class="segmented segmented--sm" role="radiogroup" aria-label="时间范围">
  <span class="segmented__indicator segmented__indicator--animate" aria-hidden="true"
        style="width: 68px; transform: translate3d(3px, 0, 0);"></span>
  <button class="segmented__btn segmented__btn--active" role="radio" aria-checked="true" tabindex="0" type="button">
    <span class="segmented__label">7 天</span>
  </button>
  <button class="segmented__btn" role="radio" aria-checked="false" tabindex="-1" type="button">
    <span class="segmented__label">30 天</span>
    <span class="segmented__count tabular">12</span>
  </button>
</div>

<style>
.segmented { position: relative; display: inline-flex; align-items: center; width: fit-content; max-width: 100%;
  padding: 3px; border-radius: 999px; border: 1px solid var(--hairline); background: var(--fill-weak); isolation: isolate; }
.segmented__indicator { position: absolute; top: 3px; bottom: 3px; left: 0; border-radius: 999px;
  background: var(--surface-strong); box-shadow: 0 1px 2px var(--segment-shadow), 0 0 0 0.5px var(--hairline);
  pointer-events: none; z-index: 0; transition: none; will-change: transform, width; }
.segmented__indicator--animate { transition: transform 205ms cubic-bezier(0.22, 1, 0.36, 1), width 205ms cubic-bezier(0.22, 1, 0.36, 1); }
.segmented__btn { position: relative; z-index: 1; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  min-height: 28px; padding: 0 11px; border: 0; border-radius: 999px; background: transparent;
  font: 500 13px/1 var(--font-sans); color: var(--description); white-space: nowrap; cursor: pointer;
  transition: color 160ms var(--ease-out); }
.segmented__btn--active { color: var(--title); font-weight: 600; }
.segmented--touch { box-sizing: border-box; height: 36px; min-height: 36px; margin: 4px 0; }
.segmented--touch .segmented__btn { min-height: 44px; height: 44px; margin: -8px 0; padding: 0 12px; line-height: 1; }
@media (prefers-reduced-motion: reduce) { .segmented__indicator, .segmented__indicator--animate { transition: none !important; } }
</style>
```
