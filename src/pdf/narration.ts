import { DEFAULT_SAFETY_LIMIT, type PlaybackChunk, splitChunks } from "../audio/chunks";
import { pdfPageSentences } from "./sentence-map";
import { encodePdfAnchor } from "./text-position";
import type { PdfSentenceRange } from "./text-runs";

type PageRun = { str: string; hasEOL: boolean };

/** Every spoken chunk of one PDF, with the page sentences they are cut from. */
export type PdfNarrationText = {
  chunks: PlaybackChunk[];
  sentences: Map<number, PdfSentenceRange[]>;
};

/**
 * Builds the spoken chunks of one page. The section is the physical page number
 * and each chunk carries the exact version-3 locator of its whole sentence, so a
 * position reached by listening restores like a clicked one.
 *
 * A sentence that continues on the next page is spoken as two chunks.
 */
export function pdfPageChunks(
  hash: string,
  page: number,
  sentences: readonly PdfSentenceRange[],
): PlaybackChunk[] {
  return sentences.flatMap((sentence) => {
    const locator = encodePdfAnchor(hash, page, sentence);
    return splitChunks(sentence.text, { limit: DEFAULT_SAFETY_LIMIT }).flatMap((span) => {
      // Fonts without a Unicode map can yield NUL, which no engine accepts.
      const text = span.text.split("\0").join(" ");
      if (!text.trim()) return [];
      return {
        section: String(page),
        start: sentence.start + span.start,
        end: sentence.start + span.end,
        text,
        locator,
      };
    });
  });
}

/**
 * Reads the text of every page in order, one page at a time. Pages without text
 * or that cannot be read are skipped. Resolves undefined once `cancelled`.
 */
export async function collectPdfNarration(options: {
  hash: string;
  pageCount: number;
  pageRuns(page: number): Promise<readonly PageRun[]>;
  cancelled(): boolean;
  onPage?(page: number): void;
}): Promise<PdfNarrationText | undefined> {
  const chunks: PlaybackChunk[] = [];
  const sentences = new Map<number, PdfSentenceRange[]>();
  for (let page = 1; page <= options.pageCount; page += 1) {
    if (options.cancelled()) return;
    try {
      const found = pdfPageSentences(await options.pageRuns(page));
      const spoken = pdfPageChunks(options.hash, page, found);
      if (spoken.length) {
        sentences.set(page, found);
        for (const chunk of spoken) chunks.push(chunk);
      }
    } catch {
      // One damaged page must not silence the rest of the book.
    }
    options.onPage?.(page);
  }
  return options.cancelled() ? undefined : { chunks, sentences };
}

/** The chunk at a page position, else the next one in the book, else the last. */
export function pdfChunkAt(chunks: readonly PlaybackChunk[], page: number, offset: number): number {
  const index = chunks.findIndex((chunk) => {
    const at = Number(chunk.section);
    return at > page || (at === page && offset < chunk.end);
  });
  return index < 0 ? Math.max(0, chunks.length - 1) : index;
}

/** The page sentence a spoken chunk belongs to. */
export function sentenceOfChunk(
  sentences: PdfNarrationText["sentences"],
  chunk: PlaybackChunk,
): PdfSentenceRange | undefined {
  return sentences
    .get(Number(chunk.section))
    ?.find((sentence) => chunk.start >= sentence.start && chunk.end <= sentence.end);
}
