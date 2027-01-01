import type { ReaderChapter } from "../reader";
import type { PdfTextRun } from "./blocks";
import { pdfPageSentences } from "./sentence-map";

/** One PDF.js text item, in extraction order. */
export type PdfPageRun = PdfTextRun;

/** A half-open offset inside one PDF.js text item. */
export type PdfRunPoint = { item: number; offset: number };

/** The v1 progress row saved by the legacy PDF reader. */
export type LegacyPdfProgress = {
  locator: string | null;
  locatorVersion: number;
  sentenceIndex: number | null;
};

/** Why a saved v1 position cannot be resolved. */
export type LegacyPdfUnresolvedReason =
  | "missing-progress"
  | "unsupported-version"
  | "invalid-locator"
  | "index-mismatch"
  | "page-out-of-range"
  | "load-failed";

/** Page-level or exact-sentence resolution of a saved v1 PDF position. */
export type LegacyPdfResolution =
  | { status: "unresolved"; reason: LegacyPdfUnresolvedReason }
  | { status: "page"; page: number }
  | {
      status: "sentence";
      page: number;
      text: string;
      start: number;
      end: number;
      from: PdfRunPoint;
      to: PdfRunPoint;
    };

/** A chapter locator written by the v1 reader: the index of the legacy chapter. */
const CHAPTER_LOCATOR = /^chapter:(0|[1-9]\d*)$/;

/** The physical page name the Rust PDF extractor gives a text-bearing page. */
const PAGE_TITLE = /^Page ([1-9]\d*)$/;

function isPageRun(value: unknown): value is PdfPageRun {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Record<string, unknown>;
  return typeof run.str === "string" && typeof run.hasEOL === "boolean";
}

/**
 * Resolves a v1 PDF reading position without writing or repairing anything.
 *
 * The legacy reader saved `chapter:K` plus the global sentence index, and its
 * chapter list only contains pages that had extractable text. The physical page
 * therefore comes from the chapter title (`Page n`), never from `K + 1`, and
 * only after the index is proven to fall inside chapter `K`. A missing,
 * unsupported, or inconsistent row and a failed page load stay unresolved; the
 * page is not guessed or clamped.
 *
 * When the page is known, at most that one page is loaded. An exact sentence
 * is returned only when the recorded text is the only copy of that whole
 * sentence in its legacy chapter and exactly one whole sentence on the page
 * equals it on both sides. Page sentence order is not evidence, a substring is
 * not evidence, and repeated text on either side yields page-level resolution
 * only. A recorded sentence that now spans several blocks selects the block at
 * its start. The caller decides how to present it; this module never substitutes a
 * different sentence.
 */
export async function resolveLegacyPdfPosition(
  progress: LegacyPdfProgress | null,
  chapters: readonly ReaderChapter[],
  pageCount: number,
  loadPage: (page: number) => Promise<readonly PdfPageRun[]>,
): Promise<LegacyPdfResolution> {
  const unresolved = (reason: LegacyPdfUnresolvedReason): LegacyPdfResolution => ({
    status: "unresolved",
    reason,
  });

  if (!progress || progress.locator === null || progress.sentenceIndex === null) {
    return unresolved("missing-progress");
  }
  if (progress.locatorVersion !== 1) return unresolved("unsupported-version");

  const chapterMatch = CHAPTER_LOCATOR.exec(progress.locator);
  if (!chapterMatch) return unresolved("invalid-locator");
  const chapterIndex = Number(chapterMatch[1]);
  const sentenceIndex = progress.sentenceIndex;
  if (!Number.isSafeInteger(chapterIndex) || chapterIndex >= chapters.length) {
    return unresolved("index-mismatch");
  }
  if (!Number.isSafeInteger(sentenceIndex) || sentenceIndex < 0) {
    return unresolved("index-mismatch");
  }

  let chapterStart = 0;
  for (let index = 0; index < chapterIndex; index += 1) {
    const previous = chapters[index];
    if (!previous || !Array.isArray(previous.sentences)) return unresolved("index-mismatch");
    chapterStart += previous.sentences.length;
  }
  const chapter = chapters[chapterIndex];
  if (
    !chapter ||
    !Array.isArray(chapter.sentences) ||
    sentenceIndex < chapterStart ||
    sentenceIndex >= chapterStart + chapter.sentences.length
  ) {
    return unresolved("index-mismatch");
  }

  const pageMatch = PAGE_TITLE.exec(chapter.title);
  if (!pageMatch) return unresolved("invalid-locator");
  const page = Number(pageMatch[1]);
  if (
    !Number.isSafeInteger(page) ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1 ||
    page > pageCount
  ) {
    return unresolved("page-out-of-range");
  }

  const sentence = chapter.sentences[sentenceIndex - chapterStart];
  let items: readonly PdfPageRun[];
  try {
    items = await loadPage(page);
  } catch {
    return unresolved("load-failed");
  }
  if (!Array.isArray(items) || !items.every(isPageRun)) return unresolved("load-failed");

  const current = pdfPageSentences(items);
  let matches = current.filter((candidate) => candidate.text === sentence);
  if (!matches.length) {
    // Without geometry the page segments as it did before block boundaries.
    const merged = pdfPageSentences(items.map(({ str, hasEOL }) => ({ str, hasEOL }))).filter(
      (candidate) => candidate.text === sentence,
    );
    if (merged.length === 1) matches = current.filter(({ start }) => start === merged[0].start);
  }
  const legacyMatches = chapter.sentences.filter((candidate) => candidate === sentence);
  if (matches.length !== 1 || legacyMatches.length !== 1) return { status: "page", page };
  const [match] = matches;
  return {
    status: "sentence",
    page,
    text: match.text,
    start: match.start,
    end: match.end,
    from: match.from,
    to: match.to,
  };
}
