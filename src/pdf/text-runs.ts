/** One address inside a page's PDF.js text items, independent of zoom. */
export type PdfPoint = { item: number; offset: number };

/** A mapped sentence range in both page text and PDF.js text-item space. */
export type PdfSentenceRange = {
  text: string;
  start: number;
  end: number;
  from: PdfPoint;
  to: PdfPoint;
};

/** Orders two points by text item first, then by UTF-16 offset within it. */
export function comparePdfPoints(a: PdfPoint, b: PdfPoint): number {
  return a.item - b.item || a.offset - b.offset;
}

/**
 * Returns the index of the sentence whose run range contains `point`, or -1
 * for whitespace between sentences and points outside every sentence.
 */
export function findSentenceAtPoint(
  sentences: readonly PdfSentenceRange[],
  point: PdfPoint,
): number {
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index];
    if (comparePdfPoints(point, sentence.from) >= 0 && comparePdfPoints(point, sentence.to) <= 0) {
      return index;
    }
  }
  return -1;
}
