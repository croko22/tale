import { textNodes } from "./document";

/** Class of the inline marks that show the spoken chunk. */
export const SPEAKING_CLASS = "tale-speaking";
const SELECTOR = `mark.${SPEAKING_CLASS}`;

/** Class of the inline marks that show the user-selected source sentence. */
export const SELECTED_CLASS = "tale-selected";
const SELECTED_SELECTOR = `mark.${SELECTED_CLASS}`;

/**
 * Marks the source range `[start, end)` of a section in place.
 *
 * Marks are inline, so pagination and source offsets do not change. Any earlier
 * mark is removed first, keeping exactly one speaking chunk visible.
 */
export function highlightRange(doc: Document, start: number, end: number): void {
  clearHighlight(doc);
  let offset = 0;
  for (const node of textNodes(doc)) {
    const nodeStart = offset;
    const nodeEnd = offset + node.length;
    offset = nodeEnd;
    if (nodeEnd <= start || nodeStart >= end) continue;
    const from = Math.max(0, start - nodeStart);
    const to = Math.min(node.length, end - nodeStart);
    if (to <= from) continue;
    const range = doc.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    const mark = doc.createElement("mark");
    mark.className = SPEAKING_CLASS;
    try {
      range.surroundContents(mark);
    } catch {
      // A boundary inside a replaced element cannot be wrapped; the next node
      // still carries the visible part of the chunk.
    }
  }
}

/** Removes every speaking mark and restores the plain text nodes. */
export function clearHighlight(doc: Document): void {
  for (const mark of Array.from(doc.querySelectorAll(SELECTOR))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
    parent.normalize();
  }
}

/**
 * Marks the exact full source sentence `[start, end)` in place with a
 * selection mark. Independent of the speaking mark: narration and selection
 * coexist and neither clears the other. Any earlier selection is replaced.
 */
export function selectRange(doc: Document, start: number, end: number): void {
  clearSelection(doc);
  let offset = 0;
  for (const node of textNodes(doc)) {
    const nodeStart = offset;
    const nodeEnd = offset + node.length;
    offset = nodeEnd;
    if (nodeEnd <= start || nodeStart >= end) continue;
    const from = Math.max(0, start - nodeStart);
    const to = Math.min(node.length, end - nodeStart);
    if (to <= from) continue;
    const range = doc.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    const mark = doc.createElement("mark");
    mark.className = SELECTED_CLASS;
    try {
      range.surroundContents(mark);
    } catch {
      // A boundary inside a replaced element cannot be wrapped; the next node
      // still carries the visible part of the sentence.
    }
  }
}

/** Removes every selection mark and restores the plain text nodes. */
export function clearSelection(doc: Document): void {
  for (const mark of Array.from(doc.querySelectorAll(SELECTED_SELECTOR))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
    parent.normalize();
  }
}
