# Tabs

Switches between sibling views or categories of the same object or page without leaving context.

**Single horizontal tab standard**: ALL horizontal in-content tabs in Bosun MUST reuse the shared animated capsule `SegmentedControl` primitive (`role="tablist"`, `apps/web/src/components/Primitives.tsx` — see [segmented-control.md](segmented-control.md)). Do not create underline tabs, boxy/soft-rounded tracks, or page-specific tab CSS variants. (Only vertical settings sidebar navigation uses the vertical variant below.)

## Anatomy

1. **Tab list (capsule rail)**: compact recessed full-capsule rail (`fill-weak`, `1px solid var(--hairline)`, `border-radius: 999px`, `padding: 3px`, `width: fit-content` or `equal` grid on mobile); wraps in `.segmented-scroll-wrap` when scrolling horizontally.
2. **Trigger**: centered capsule button (`border-radius: 999px`), label (`500` inactive / `600` selected), optional leading icon, optional plain tabular count (`11px`, `text-helper` inactive / `text-description` active).
3. **Gliding capsule indicator**: ONE raised full-capsule `surface-strong` pill (`top: 3px; bottom: 3px; border-radius: 999px; box-shadow: 0 1px 2px var(--segment-shadow), 0 0 0 0.5px var(--hairline)`) sliding smoothly (`205ms cubic-bezier(0.22, 1, 0.36, 1)`) while adapting width to the active label.
4. **Panel**: the content for the selected trigger.

## Variants and sizes

| Variant | Rail height | Trigger padding | Shell padding | Typography | Indicator | Container |
|---|---|---|---|---|---|---|
| **Unified Animated Capsule Tabs (all horizontal tabs)** | `xs` 30px actual (`min-height: 28px`, 22px item + 8px chrome) / `sm` 34px actual (`min-height: 32px`, 26px item + 8px chrome) / `md` 36px (`28 + 8`) / `touch` fixed 36px visual rail with centered 44px hit buttons via `margin: -8px 0` | 0 8px / 0 10px / 0 11px (`0 6px` in equal mobile grid) | 3px (+ 1px border) | 11.5–13px, `500` inactive / `600` active | Gliding raised `surface-strong` capsule (`border-radius: 999px`, `0 1px 2px var(--segment-shadow), 0 0 0 0.5px var(--hairline)`) | `fill-weak`, `1px solid var(--hairline)`, `border-radius: 999px` |
| Vertical (settings sidebar only) | 34–36px items | 0 10px | 2px | Body 13.5/20, 400 / 500 selected | Selected item `fill`, `9px` radius | Transparent, 220–248px column |

- Count after a label: `11px`, `500`, `tabular-nums`, `4–5px` gap. Plain number, never a colored pill. Use `hideCountsWhenTight` on narrow equal grids (`<= 400px`) so all 5 tabs remain legible at 320px.
- Primary phone bottom navigation (`MobileDockNav`) and file editor tabs are distinct navigation chrome and do not use in-content tab strips.

## States

| Part | Default | Hover | Pressed | Focus-visible | Selected | Disabled |
|---|---|---|---|---|---|---|
| Capsule tab label | `text-description` (`500`) | `text-subtitle` | `text-title` | focus ring (`0 0 0 2px var(--composer-focus-ring)`) | `text-title` (`600`) + gliding `surface-strong` capsule | `opacity: 0.45` |
| Vertical item | `text-subtitle` | `text-title` on `fill-weak` | `fill-medium` | focus ring | `text-title` on `fill` | `text-disabled` |
| Count | `text-helper` | same | same | — | `text-description` | `opacity: 0.45` |

## Behavior

- **Keyboard**: roving `tabIndex` (`0` on selected, `-1` on others). `Tab` moves into/out of the list; `ArrowLeft` / `ArrowRight` (`ArrowUp` / `ArrowDown` for vertical) move and select (wrapping at ends); `Home` / `End` jump to first/last enabled tab. Disabled triggers are skipped.
- **Route tabs**: when each tab is a top-level route link, render `<nav aria-label>` with `aria-current="page"`; don't apply `role="tab"` to links.
- **Motion, first paint & resize**: the capsule indicator positions immediately (`data-animate="false"`) on initial paint, resize, orientation change, `document.fonts.ready`, count/width changes, and scroll, and glides smoothly (`205ms cubic-bezier(0.22, 1, 0.36, 1)`) on active tab changes. Observers stay bound across selection changes and ignore unchanged `(left, width)` measurements so glides are never cancelled mid-flight. Respect `prefers-reduced-motion: reduce` (instant everywhere).
- **Overflow**: intrinsically sized rails scroll horizontally inside `.segmented-scroll-wrap` with hidden scrollbar; equal mobile rails (`equal` + `touch` + `hideCountsWhenTight`) keep 4–5 tabs visible simultaneously at 320 / 375 / 430px. Never wrap tab labels onto two lines.
- Panels that hold media or polling work pause it when hidden.

## Accessibility

- In-page horizontal tabs: reuse `SegmentedControl` with `role="tablist"` (`aria-label`), `role="tab"` (`aria-selected`, roving `tabIndex`), decorative indicator (`aria-hidden="true"`), and `>= 44px` touch hit targets when `touch` is set.
- Counts are read as part of the accessible name ("会话 4").

## Do / Don't

- **Do** reuse the single shared `SegmentedControl` capsule component for every horizontal tab bar across search, tasks, usage, settings, and model pickers.
- **Do** keep labels short nouns ("全部", "会话", "列表", "编排图").
- **Do** verify initial paint, glide animation, observer stability, resize, reduced motion, and 320/375/430px touch geometry in regression tests.
- **Don't** revert to boxy/soft-rounded (`8px/6px` or `10px/8px`) tracks, underline tabs, or bespoke tab CSS.
- **Don't** put colored count pills, gradients, emoji, or ALL CAPS labels on tabs.
- **Don't** nest horizontal tab strips inside horizontal tab strips.

## Example

```tsx
<SegmentedControl<TabId>
  role="tablist"
  size="sm"
  touch
  equal
  hideCountsWhenTight
  label="搜索分类"
  testId="palette-tabs"
  value={category}
  onChange={setCategory}
  items={[
    { id: "all", label: "全部" },
    { id: "sessions", label: "会话", count: 4 },
    { id: "messages", label: "消息" },
  ]}
/>
```
