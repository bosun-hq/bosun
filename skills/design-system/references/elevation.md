# Elevation

Purpose: the four shadows, how to pair them with surfaces and borders, and when not to use depth at all.

## Shadows

All shadows are black at low opacity. Never colored, never glowing.

| Role | Value | Use |
|---|---|---|
| default | `0 1px 3px 0 rgba(0,0,0,.04)` | The moving part of a control: selected segment, switch thumb |
| card | `0 2px 8px 0 rgba(0,0,0,.02)` | Kept for existing marketing pages. Not for product screens |
| popover | `0 12px 24px -4px rgba(0,0,0,.06), 0 0 1px 0 rgba(0,0,0,.1)` | Menus, dropdowns, popovers, tooltips, toasts |
| modal | `0 12px 32px -4px rgba(0,0,0,.08), 0 0 1px 0 rgba(0,0,0,.1)` | Dialogs, off-canvas drawers |

Expose them as `--shadow-default`, `--shadow-card`, `--shadow-popover` and `--shadow-modal`.

**A shadow means that something floats over the page.** Cards, rows, panels, tiles, inputs and everything in a conversation rest on the page and have none.

One shadow role per element. Do not stack `default` and `popover`, and do not invent intermediate shadows.

## Surface pairing

| Layer | Surface | Border | Shadow |
|---|---|---|---|
| Page | background | — | — |
| Recessed area | background-medium or fill-weak | optional border-light | — |
| Card, panel | fill-weak, or surface | none on fill-weak, 1px border-light on surface | — |
| Inset area in a card | fill-weak | none (dashed border for drop zones) | — |
| Menu, popover, select list | surface-medium | 0.5–1px border-light | popover |
| Tooltip, toast | surface-strong | 0.5px border-light | popover |
| Dialog with overlay | surface | none or 0.5px inset border | modal |
| Drawer | surface | — | modal |
| Backdrop | overlay (`#00000099`), optional 2px blur | — | — |

A floating layer without a backdrop must be at least `surface-medium`, so it still separates from a card in dark mode, where shadows nearly vanish.

## Borders vs shadows

- Borders and fills define structure; shadows mean floating.
- Use a border or a fill, and no shadow, for: cards, table rows, list items, panels, inputs, chips, alerts.
- A step of the agent (a command, an edited file) is a light row without a frame. Only what opens under it, such as a diff, gets a thin border.
- Use a shadow only for floating layers: menus, popovers, tooltips, toasts, dialogs, drawers.
- Hover on a clickable card changes the border to `border` or the background to `fill-weak`. It does not grow the shadow.

## Dark mode

- Shadows are nearly invisible on dark backgrounds. Depth comes from the surface step (`#1d1d1c` page → `#242321` card → `#2b2a29` menu → `#333130` toast) plus the border.
- Do not compensate with stronger or lighter shadows, white glows or inner highlights.

## Z-order

| Layer | z-index |
|---|---|
| Sticky top bar | 30 |
| Menus, popovers | 60 |
| Dialog backdrop and dialog | 70 |
| Toasts | 80 |
| Tooltips | 90 |

## No nested cards

- A card inside a card doubles borders, radii and shadows and makes hierarchy unclear.
- Inside a card, group with whitespace, then a divider, then a `fill-weak` panel without shadow.
- A list of items inside a card is rows separated by `border-light`, not mini-cards.
- A workspace card holds content directly; its items are not each a raised card unless they are a real card grid (media, templates).

## Marketing exception

A standalone hero card on a marketing or status page may use a softer layered shadow (warm-tinted, very low opacity). Keep it to one card per page and never use it in product screens.

## Don't

- `shadow-lg`, `shadow-xl`, or any shadow with blur over 32px in product UI.
- Colored shadows matching a brand or status color; neon glows on focus or hover.
- Glassmorphism: translucent cards with backdrop blur over a gradient.
- Hover lift with a big shadow jump (`translateY(-4px)` plus `shadow-2xl`).
- Inner shadows and bevels to fake 3D buttons.
- Every element elevated: when everything floats, nothing does.
