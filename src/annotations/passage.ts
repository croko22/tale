import type { Annotation, HighlightColor } from "../bindings";

/** Half-open UTF-16 offsets into the unchanged source text of one section. */
export type Span = { start: number; end: number };

/** One rendered text node and where its text starts in the section. */
export type PlacedText = { node: Text; start: number };

/** Text the reader chose, with the exact source it covers. */
export type Passage = Span & { section: string; quote: string };

/** Highlight colours, in menu order. */
export const COLORS: readonly HighlightColor[] = ["yellow", "green", "blue", "pink", "purple"];

/** Longest passage one highlight may cover; the library refuses longer ones. */
const QUOTE_LIMIT = 20_000;

/** Puts consecutive text nodes at their offsets, starting from zero. */
export function placeText(nodes: readonly Text[]): PlacedText[] {
  let start = 0;
  return nodes.map((node) => {
    const placed = { node, start };
    start += node.length;
    return placed;
  });
}

/** The source span a DOM range covers, or undefined when it covers no text. */
export function spanOf(range: Range, texts: readonly PlacedText[]): Span | undefined {
  let found: Span | undefined;
  for (const { node, start } of texts) {
    if (!range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (to <= from) continue;
    found ??= { start: start + from, end: start + to };
    found.end = start + to;
  }
  return found;
}

/** The DOM range that shows a source span, or undefined when none of it is rendered. */
export function rangeOf(span: Span, texts: readonly PlacedText[]): Range | undefined {
  let range: Range | undefined;
  for (const { node, start } of texts) {
    const from = Math.max(0, span.start - start);
    const to = Math.min(node.length, span.end - start);
    if (to <= from) continue;
    if (!range) {
      range = node.ownerDocument.createRange();
      range.setStart(node, from);
    }
    range.setEnd(node, to);
  }
  return range;
}

/** A passage without the blank edges a drag often includes. */
export function passageOf(section: string, text: string, span: Span): Passage | undefined {
  const raw = text.slice(span.start, span.end);
  const quote = raw.trim();
  if (!quote || quote.length > QUOTE_LIMIT) return undefined;
  const start = span.start + raw.indexOf(quote);
  return { section, start, end: start + quote.length, quote };
}

/**
 * Where a saved highlight is in the current text. When an update changed how a
 * section is read, the nearest identical text is used; otherwise nothing is
 * shown, because marking a different sentence would be worse.
 */
export function locate(annotation: Annotation, text: string): Span | undefined {
  const { start, end, quote } = annotation;
  if (text.slice(start, end) === quote) return { start, end };
  const before = text.lastIndexOf(quote, start);
  const after = text.indexOf(quote, start);
  if (before < 0 && after < 0) return undefined;
  const nearest = before < 0 || (after >= 0 && after - start < start - before) ? after : before;
  return { start: nearest, end: nearest + quote.length };
}

/** The highlight at a source offset; the shortest one where several overlap. */
export function annotationAt(
  annotations: readonly Annotation[],
  section: string,
  text: string,
  offset: number,
): Annotation | undefined {
  let found: { annotation: Annotation; length: number } | undefined;
  for (const annotation of annotations) {
    if (annotation.section !== section) continue;
    const span = locate(annotation, text);
    if (!span || offset < span.start || offset >= span.end) continue;
    const length = span.end - span.start;
    if (!found || length < found.length) found = { annotation, length };
  }
  return found?.annotation;
}
