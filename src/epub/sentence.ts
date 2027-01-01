import { sectionChunks } from "../audio/chunks";

/** Inclusive-start, exclusive-end offsets into the unchanged section source text. */
export type SentenceSpan = { start: number; end: number };

/**
 * The exact full source sentence containing `sourceOffset`, independent of
 * narration chunking. Returns `undefined` when the offset falls in whitespace
 * between sentences or no sentence covers it.
 */
export function sentenceSpanAt(
  doc: Document,
  sectionId: string,
  sourceOffset: number,
): SentenceSpan | undefined {
  // No oversized-sentence splitting: selection unit is the whole sentence,
  // never a long narration chunk piece. Reuses the shared segmenter.
  const chunks = sectionChunks(doc, sectionId, { limit: Number.MAX_SAFE_INTEGER });
  const hit = chunks.find((chunk) => sourceOffset >= chunk.start && sourceOffset < chunk.end);
  return hit ? { start: hit.start, end: hit.end } : undefined;
}
