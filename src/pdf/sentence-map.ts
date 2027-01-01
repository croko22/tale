import { splitChunks } from "../audio/chunks";
import { type PdfTextRun, pdfBlocks } from "./blocks";

type RunPoint = { item: number; offset: number };
type PageSentence = { text: string; start: number; end: number; from: RunPoint; to: RunPoint };

/** The text of one page and where each of its PDF.js items is in it. */
export type PdfPageSource = {
  text: string;
  runs: { item: number; start: number; end: number }[];
};

/** Joins the items of a page in extraction order; a soft line break is one space. */
export function pdfPageSource(items: readonly { str: string; hasEOL: boolean }[]): PdfPageSource {
  const parts: string[] = [];
  const runs: PdfPageSource["runs"] = [];
  let length = 0;
  for (const [item, { str, hasEOL }] of items.entries()) {
    if (str.length) runs.push({ item, start: length, end: length + str.length });
    parts.push(str);
    length += str.length;
    if (hasEOL) {
      parts.push(" ");
      length++;
    }
  }
  return { text: parts.join(""), runs };
}

/**
 * Map one PDF.js page in extraction order, before zoom or CSS layout. The caller
 * supplies text items only (no marked-content entries). A soft line break adds
 * one space; adjacent runs otherwise concatenate without inventing word breaks.
 * Both page and run offsets are half-open UTF-16 offsets, as used by DOM Range.
 * Item geometry, when given, only adds sentence boundaries between blocks.
 */
export function pdfPageSentences(items: readonly PdfTextRun[]): PageSentence[] {
  const { text, runs } = pdfPageSource(items);

  // Sentence spans are ordered and trimmed. Their first and last characters
  // therefore always belong to real runs, never the synthetic line separator.
  let cursor = 0;
  const blocks = pdfBlocks(items);
  const spans = blocks.flatMap(({ start, entry }, index) => {
    let block = text.slice(start, blocks[index + 1]?.start);
    // Same-length filler keeps a contents entry's leader dots from ending it.
    if (entry) block = block.replace(/(?:\.[ \t]?){4,}/g, (dots) => "x".repeat(dots.length));
    return splitChunks(block, { limit: Number.MAX_SAFE_INTEGER }).map((span) => ({
      start: start + span.start,
      end: start + span.end,
      text: text.slice(start + span.start, start + span.end),
    }));
  });
  return spans.map((span) => {
    while (runs[cursor].end <= span.start) cursor++;
    const from = { item: runs[cursor].item, offset: span.start - runs[cursor].start };
    while (runs[cursor].end < span.end) cursor++;
    const to = { item: runs[cursor].item, offset: span.end - runs[cursor].start };
    return { ...span, from, to };
  });
}
