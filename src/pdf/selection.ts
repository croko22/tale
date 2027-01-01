/**
 * DOM mapping for the PDF selectable text layer.
 *
 * The visible sentence mark is built from PDF.js text-item geometry, never from
 * `Range.toString()`: the text layer stores each PDF.js item in its own span
 * (`data-pdf-item`), so a sentence span is the half-open `from`/`to` item range
 * produced by `pdfPageSentences`. Offsets are UTF-16 code units, matching both
 * the language segmenter and DOM text nodes.
 */

import type { PlacedText } from "../annotations/passage";
import type { PdfPageSource } from "./sentence-map";
import type { PdfSentenceRange } from "./text-runs";

/** Class carried by every visible sentence mark. */
export const PDF_SENTENCE_MARK_CLASS = "pdf-sentence-selection";

/** The run-space range of one sentence, as returned by `pdfPageSentences`. */
export type PdfHighlightRange = Pick<PdfSentenceRange, "from" | "to">;

/** The text nodes inside `root`, in document order. */
function textNodesOf(root: Node): Text[] {
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes;
}

/** Puts the text nodes of a rendered page at their offsets in the page text. */
export function placePdfText(container: HTMLElement, source: PdfPageSource): PlacedText[] {
  const elements = new Map(
    Array.from(container.querySelectorAll<HTMLElement>("[data-pdf-item]"), (element) => [
      Number(element.dataset.pdfItem),
      element,
    ]),
  );
  return source.runs.flatMap(({ item, start, end }) => {
    const element = elements.get(item);
    // A layer that does not show the item as extracted cannot be addressed.
    if (!element || element.textContent?.length !== end - start) return [];
    let at = start;
    return textNodesOf(element).map((node) => {
      const placed = { node, start: at };
      at += node.length;
      return placed;
    });
  });
}

/** Wraps `[start, end)` of one item element in marks, splitting text nodes. */
function wrapItemText(element: HTMLElement, start: number, end: number): HTMLElement[] {
  const pieces: { node: Text; start: number; end: number }[] = [];
  let cursor = 0;
  for (const node of textNodesOf(element)) {
    const length = node.data.length;
    const from = Math.max(start, cursor);
    const to = Math.min(end, cursor + length);
    if (to > from) pieces.push({ node, start: from - cursor, end: to - cursor });
    cursor += length;
  }

  const marks: HTMLElement[] = [];
  for (const piece of pieces) {
    const text = piece.node.splitText(piece.start);
    text.splitText(piece.end - piece.start);
    const mark = document.createElement("mark");
    mark.className = PDF_SENTENCE_MARK_CLASS;
    mark.dataset.pdfSentence = "";
    text.parentNode?.replaceChild(mark, text);
    mark.append(text);
    marks.push(mark);
  }
  return marks;
}

/**
 * Visibly marks one sentence across the current text layer.
 *
 * Every PDF.js item overlapped by the sentence is wrapped from its own start,
 * middle, or end; items outside the range are untouched. Missing items are
 * skipped instead of guessing a nearby span. Returns the created marks.
 */
export function applyPdfSentenceHighlight(
  container: HTMLElement,
  range: PdfHighlightRange,
): HTMLElement[] {
  const { from, to } = range;
  if (
    !Number.isSafeInteger(from.item) ||
    !Number.isSafeInteger(to.item) ||
    !Number.isSafeInteger(from.offset) ||
    !Number.isSafeInteger(to.offset) ||
    to.item < from.item ||
    from.offset < 0 ||
    to.offset < 0
  ) {
    return [];
  }

  const marks: HTMLElement[] = [];
  for (let item = from.item; item <= to.item; item += 1) {
    const element = container.querySelector<HTMLElement>(`[data-pdf-item="${item}"]`);
    if (!element) continue;
    const length = element.textContent?.length ?? 0;
    const start = item === from.item ? Math.min(from.offset, length) : 0;
    const end = item === to.item ? Math.min(to.offset, length) : length;
    if (end <= start) continue;
    marks.push(...wrapItemText(element, start, end));
  }
  return marks;
}

/** Removes every sentence mark and merges the split text nodes back. */
export function clearPdfSentenceHighlight(container: HTMLElement): void {
  const marks = Array.from(
    container.querySelectorAll<HTMLElement>(`mark.${PDF_SENTENCE_MARK_CLASS}`),
  );
  for (const mark of marks) {
    const parent = mark.parentNode;
    mark.replaceWith(...Array.from(mark.childNodes));
    parent?.normalize();
  }
}

/**
 * Maps a caret `(node, offset)` inside one text item to that item's UTF-16
 * offset. Returns -1 when the caret belongs to a different item, so a click on
 * the page margin or between items is never turned into a sentence.
 */
export function textOffsetInItem(root: HTMLElement, node: Node | null, offset: number): number {
  if (!node) return -1;
  let total = 0;
  for (const text of textNodesOf(root)) {
    if (text === node) return total + Math.max(0, Math.min(offset, text.data.length));
    total += text.data.length;
  }
  // A caret reported on the element itself can only sit at its boundary.
  if (node === root) return total;
  return -1;
}
