import type { PlaybackChunk } from "./chunks";

/** Source text shown on one page; equal ends mean the page has no text. */
export type PageText = { section: string; start: number; end: number };

/** What the visible page offers to narration, as indexes into the book's chunks. */
export type VisiblePage = {
  /** Where narration starts when it begins on this page; undefined without text. */
  first: number | undefined;
  /** Whether any part of a chunk is on the page. */
  shows(index: number): boolean;
};

/**
 * Finds the first chunk that begins on the page. A page inside one long chunk
 * starts at that chunk, a page without text at the next chunk of its section,
 * and a section without speech at `fallback`.
 */
export function visiblePage(
  chunks: readonly PlaybackChunk[],
  page: PageText,
  fallback?: number,
): VisiblePage {
  const shows = (index: number) => {
    const chunk = chunks[index];
    return chunk?.section === page.section && chunk.start < page.end && chunk.end > page.start;
  };
  let first = chunks.findIndex(
    (chunk) => chunk.section === page.section && chunk.start >= page.start,
  );
  if (!shows(first)) {
    const covering = chunks.findIndex((_, index) => shows(index));
    if (covering >= 0) first = covering;
  }
  return { first: first < 0 ? fallback : first, shows };
}
