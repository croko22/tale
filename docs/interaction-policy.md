# Interaction policy: native-first controls

tale keeps the platform's own elements as the default for anything interactive, and treats a
headless/custom primitive as a proposal that has to earn its place. This note records the policy
and how it stays testable.

## Default: use the platform control

Interactive surfaces use native elements whose semantics, keyboard behavior, and focus handling
come from the engine:

| Surface | Control | Notes |
| --- | --- | --- |
| Library search | `input type="search"` inside a `<label>` | paints the shared `:focus-visible` ring from `base.css` |
| Layout switch | `<fieldset>` + `<button aria-pressed>` | "Grid view" / "List view" |
| Filter navigation | `<button aria-current>` in a `<nav>` | selected state is exposed to assistive tech, not class-only |
| Theme | `<fieldset>` + `<button aria-pressed>` | Dark / Light / Sepia, for the whole application |
| Interface size | `<fieldset>` + three `<button>`s | automatic per monitor until changed |
| Sentence selection | `<button aria-pressed>` per sentence | selection is visible in the accessibility tree |
| Reading status | native `<select>` | labeled per book |
| Import dialog | native `<dialog>` | the element manages focus |

Rules:

1. A control the platform can express stays a platform element, even if it looks unstyled; visual
   fit comes from tokens and plain CSS, not from custom widgets.
2. Focus visibility comes from `:focus-visible` and the shared `--focus` outline. Do not reset
   `outline` in a component unless that component paints an explicit focus-visible ring instead.
3. Keyboard activation is the browser's job. If a control needs custom key handling to match a
   native element, the design is wrong before the keyboard is.

## When a headless primitive may be evaluated

Only for a demonstrated custom interaction requirement a platform element cannot meet (rich
popover, slider with custom semantics, virtualized list, ...). A proposal must include, before
adoption:

- the gap: the exact requirement the native control cannot satisfy;
- proof of keyboard and focus behavior in the target webview (WebKitGTK on Linux), not only in a
  jsdom test;
- the measured shipped-bundle and idle-memory cost, against tale's lean-installer constraints.

If a native control with CSS meets the requirement, choose the native control.

## How this stays verified

- `src/css-focus.test.ts` recomputes the stylesheet cascade for the library search input and fails
  if the shared `:focus-visible` ring is cancelled again.
- `src/App.test.tsx` drives the library and reader controls with a real Tab keypress and
  Enter/Space activation via `@testing-library/user-event`, not only synthetic clicks.
- Real-browser evidence (Firefox via Playwright, real Tab keypress) covers the search ring at
  desktop and narrow widths; under forced-colors emulation the ring is retained and repainted
  with the system colour (`solid 2px rgb(0, 0, 0)`), so high-contrast hosts keep a visible ring.
  Windows High Contrast and the WebKitGTK host remain manual checks where their emulation is
  unavailable.
