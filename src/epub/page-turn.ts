import { textNodes } from "./document";

const interactive =
  'a,button,form,input,select,textarea,label,summary,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="link"],[role="textbox"],[role="slider"]';

function isInteractive(target: EventTarget | null): boolean {
  return Boolean((target as Element | null)?.closest?.(interactive));
}

/** A geometric hit on a real, non-whitespace source character. */
export type TextHit = { node: Text; nodeOffset: number; sourceOffset: number };

function contains(rect: DOMRect, x: number, y: number): boolean {
  if (rect.width <= 0 && rect.height <= 0) return false;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * Maps a viewport point to a non-whitespace character, across inline markup.
 *
 * A caret snapped to nearby text is not a hit: the point must lie inside an
 * actual character rectangle. Whitespace (space characters, gaps, empty areas)
 * never hits. `sourceOffset` addresses the unchanged source text.
 */
export function textHitAt(doc: Document, x: number, y: number): TextHit | undefined {
  const range = doc.createRange();
  let source = 0;
  for (const text of textNodes(doc)) {
    const data = text.data;
    const base = source;
    source += text.length;
    for (let index = 0; index < data.length; index++) {
      if (/\s/.test(data[index])) continue;
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      for (const rect of Array.from(range.getClientRects?.() ?? [])) {
        if (contains(rect, x, y))
          return { node: text, nodeOffset: index, sourceOffset: base + index };
      }
    }
  }
  return undefined;
}

function modified(event: MouseEvent | KeyboardEvent): boolean {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
}

/** Shared keyboard handling for the reader chrome and its scriptless frames. */
export function keyboardTurn(event: KeyboardEvent): number | undefined {
  if (event.defaultPrevented || modified(event) || isInteractive(event.target)) return;
  if (["ArrowRight", "PageDown"].includes(event.key)) return 1;
  if (["ArrowLeft", "PageUp"].includes(event.key)) return -1;
}

/**
 * Routes scriptless book interactions through the reader's navigation queue.
 *
 * A primary unmodified click on a real source character selects the exact
 * sentence (`select`, given the unchanged source offset) instead of turning;
 * whitespace, blocked, modified, non-primary, interactive and drag clicks
 * keep their page-turn rules. Nothing here starts narration.
 */
export function bindPageTurns(
  doc: Document,
  turn: (delta: number) => void,
  select?: (sourceOffset: number) => void,
): void {
  let gesture: { x: number; y: number; blocked: boolean } | undefined;
  const selected = () => Boolean(doc.getSelection()?.toString());
  doc.addEventListener("pointerdown", (event) => {
    gesture = { x: event.clientX, y: event.clientY, blocked: selected() };
  });
  doc.addEventListener("pointermove", (event) => {
    if (gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 5)
      gesture.blocked = true;
  });
  doc.addEventListener("pointercancel", () => {
    if (gesture) gesture.blocked = true;
  });
  doc.addEventListener(
    "click",
    (event) => {
      if ((event.target as Element | null)?.closest?.("a")) event.preventDefault();
    },
    true,
  );
  doc.addEventListener("click", (event) => {
    const blocked = gesture?.blocked;
    gesture = undefined;
    if (
      blocked ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.detail !== 1 ||
      modified(event) ||
      isInteractive(event.target) ||
      selected()
    )
      return;
    // A caret snapped to nearby text is not a text hit; only a real
    // non-whitespace character rectangle counts, across inline markup. The
    // two-argument seam keeps the historical page-turn behavior.
    if (select) {
      const hit = textHitAt(doc, event.clientX, event.clientY);
      if (hit) {
        select(hit.sourceOffset);
        return;
      }
    }
    // clientX is local to the visible frame even after CSS columns scroll horizontally.
    const width = doc.defaultView?.innerWidth ?? 0;
    if (width > 0 && event.clientX >= 0 && event.clientX < width)
      turn(event.clientX < width / 2 ? -1 : 1);
  });
  doc.addEventListener("keydown", (event) => {
    const delta = keyboardTurn(event);
    if (delta === undefined) return;
    event.preventDefault();
    turn(delta);
  });
}
