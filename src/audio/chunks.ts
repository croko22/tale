import { textNodes } from "../epub/document";

/** The containing chunk, else the next chunk in that section, else its last. */
export function chunkAt(chunks: PlaybackChunk[], section: string, offset: number): number {
  const indexes = chunks.flatMap((chunk, index) => (chunk.section === section ? [index] : []));
  return indexes.find((i) => offset < chunks[i].end) ?? indexes[indexes.length - 1] ?? 0;
}

/**
 * Provisional ceiling for one spoken chunk, in UTF-16 code units.
 *
 * Whole sentences are never split below this size. The number is deliberately
 * generous and stays provisional until oversized-input synthesis latency, peak
 * memory, and cancellation are measured on the reference machine.
 */
export const DEFAULT_SAFETY_LIMIT = 1200;

/** One spoken chunk, addressed by its range in the section's source text. */
export type PlaybackChunk = {
  section: string;
  start: number;
  end: number;
  text: string;
  /** The source quote validating a version-2 EPUB checkpoint. */
  quote?: string;
  /** A ready checkpoint, for formats that do not use EPUB source anchors. */
  locator?: string;
};

/** A chunk range inside one piece of text. */
type Span = { start: number; end: number };

/** A spoken chunk inside one piece of text. */
export type ChunkSpan = Span & { text: string };

/** Elements whose boundary ends an unfinished sentence. */
const BLOCK_ELEMENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "td",
  "th",
  "dt",
  "dd",
  "figcaption",
  "caption",
  "address",
  "details",
  "summary",
  "aside",
  "article",
  "section",
  "header",
  "footer",
  "div",
  "main",
  "nav",
  "body",
]);

/** Sentence-final tokens that introduce text rather than ending a sentence. */
const ABBREVIATIONS = new Set([
  "mr.",
  "mrs.",
  "ms.",
  "dr.",
  "prof.",
  "sr.",
  "jr.",
  "st.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "a.m.",
  "p.m.",
  "no.",
  "fig.",
  "vol.",
  "ch.",
  "cf.",
  "al.",
]);

const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", "'", '"']);

type SentenceSegmenter = {
  segment: (input: string) => Iterable<{ segment: string; index: number }>;
};

type SegmenterConstructor = new (
  locales?: string | string[],
  options?: { granularity: "sentence" },
) => SentenceSegmenter;

/** Whether the text ends on a token that introduces more text. */
export function isAbbreviation(text: string): boolean {
  const word = text.trim().split(/\s+/).pop()?.toLowerCase() ?? "";
  return ABBREVIATIONS.has(word) || /^(?:[a-z]\.)+$/.test(word);
}

/**
 * Replaces URLs, emails, dotted numbers, and dotted initial chains with
 * same-length filler so the segmenter cannot split inside them.
 *
 * The mask keeps UTF-16 length identical, so every reported index still
 * addresses the original text.
 */
function maskProtected(text: string): string {
  const masked = text.split("");
  const mask = (start: number, end: number) => {
    for (let index = start; index < end; index++) masked[index] = "x";
  };

  for (const match of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi)) {
    let end = (match.index ?? 0) + match[0].length;
    const start = match.index ?? 0;
    while (end > start && TRAILING_PUNCTUATION.has(text[end - 1])) end--;
    mask(start, end);
  }
  for (const match of text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
    const start = match.index ?? 0;
    mask(start, start + match[0].length);
  }
  for (const match of text.matchAll(/\d+(?:\.\d+)+/g)) {
    const start = match.index ?? 0;
    mask(start, start + match[0].length);
  }
  for (const match of text.matchAll(/\b(?:[A-Za-z]\.){2,}/g)) {
    const start = match.index ?? 0;
    mask(start, start + match[0].length);
  }
  return masked.join("");
}

function trimSpan(text: string, span: Span): Span {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return { start, end };
}

function segmentSentences(text: string): Span[] {
  const masked = maskProtected(text);
  const spans: Span[] = [];
  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;

  if (Segmenter) {
    for (const part of new Segmenter(undefined, { granularity: "sentence" }).segment(masked)) {
      spans.push({ start: part.index, end: part.index + part.segment.length });
    }
  } else {
    const pattern = /[^.!?]+[.!?]+|[^.!?]+$/g;
    for (const match of masked.matchAll(pattern)) {
      const start = match.index ?? 0;
      spans.push({ start, end: start + match[0].length });
    }
  }

  return spans.map((span) => trimSpan(text, span)).filter((span) => span.end > span.start);
}

/** Joins a sentence that ends on an abbreviation with the sentence after it. */
function mergeAbbreviations(text: string, spans: Span[]): Span[] {
  const merged: Span[] = [];
  let pending: Span | null = null;
  for (const span of spans) {
    pending = pending
      ? { start: pending.start, end: span.end }
      : { start: span.start, end: span.end };
    if (isAbbreviation(text.slice(pending.start, pending.end))) continue;
    merged.push(pending);
    pending = null;
  }
  if (pending) merged.push(pending);
  return merged;
}

/** Finds the last boundary in `haystack` between `from` and `to` that precedes text. */
function lastBoundary(haystack: string, from: number, to: number, pattern: RegExp): number {
  const window = haystack.slice(from, to);
  let best = -1;
  for (const match of window.matchAll(pattern)) {
    const end = from + (match.index ?? 0) + match[0].length;
    if (end > from && end < to) best = end;
  }
  return best;
}

function splitOversize(text: string, span: Span, limit: number): Span[] {
  if (span.end - span.start <= limit) return [span];

  const hardStop = Math.min(span.start + limit, span.end);
  const clause = lastBoundary(text, span.start + 1, hardStop + 1, /[,;:—–]\s/g);
  const word = lastBoundary(text, span.start + 1, hardStop + 1, /\s/g);
  const headEnd = clause > span.start ? clause : word > span.start ? word : hardStop;
  const head = trimSpan(text, { start: span.start, end: headEnd });
  const tail = trimSpan(text, { start: headEnd, end: span.end });

  if (head.end <= head.start) return [span];
  return [head, ...(tail.end > tail.start ? splitOversize(text, tail, limit) : [])];
}

/**
 * Splits text into spoken chunks: sentences that honor the chunking contract,
 * with only oversized sentences broken at a clause and then a word boundary.
 */
export function splitChunks(text: string, options: { limit?: number } = {}): ChunkSpan[] {
  const limit = options.limit ?? DEFAULT_SAFETY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Chunk limit must be positive.");
  if (!text.trim()) return [];
  return mergeAbbreviations(text, segmentSentences(text))
    .flatMap((span) => splitOversize(text, span, limit))
    .map((span) => ({ ...span, text: text.slice(span.start, span.end) }));
}

function nearestBlock(node: Text): Element {
  let element = node.parentElement;
  while (element && !BLOCK_ELEMENTS.has(element.localName)) element = element.parentElement;
  return element ?? (node.ownerDocument?.body as Element);
}

/**
 * Builds playback chunks for one EPUB section.
 *
 * Structural boundaries (paragraphs, headings, list items) close unfinished
 * text, chunks never cross a section, and every range addresses the exact
 * source text used by the reader's saved positions.
 */
export function sectionChunks(
  doc: Document,
  sectionId: string,
  options: { limit?: number } = {},
): PlaybackChunk[] {
  const nodes = textNodes(doc);
  const text = nodes.map((node) => node.data).join("");
  const groups: { block: Element; start: number; end: number }[] = [];
  let offset = 0;

  for (const node of nodes) {
    const start = offset;
    offset += node.length;
    if (!node.data.trim()) continue;
    const block = nearestBlock(node);
    const current = groups[groups.length - 1];
    if (current && current.block === block) current.end = offset;
    else groups.push({ block, start, end: offset });
  }

  const limit = options.limit ?? DEFAULT_SAFETY_LIMIT;
  const chunks: PlaybackChunk[] = [];
  for (const group of groups) {
    const groupText = text.slice(group.start, group.end);
    for (const span of splitChunks(groupText, { limit })) {
      const start = group.start + span.start;
      const end = group.start + span.end;
      chunks.push({
        section: sectionId,
        start,
        end,
        text: text.slice(start, end),
        quote: text.slice(start, start + 64),
      });
    }
  }
  return chunks;
}
