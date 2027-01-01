/**
 * Version-3 PDF text anchors: pure encode/decode/resolve for exact selected
 * sentence restore.
 *
 * ## Encoding
 *
 * A locator is the JSON text `{ "kind": "pdf-text", hash, page, start, end,
 * quote }` stored as the opaque version-3 progress locator (the locator
 * `version` argument is authoritative and is not repeated inside the JSON):
 *
 * - `hash` is the lowercase 64-character hexadecimal BLAKE3 content hash of the
 *   imported PDF source. It binds the anchor to the exact file identity, so a
 *   re-import under a new path with identical bytes still matches and any
 *   different source rejects. Other lengths, uppercase or non-hex text reject.
 * - `page` is the 1-based physical page index.
 * - `start` and `end` are half-open UTF-16 offsets into the page's normalized
 *   text, exactly as produced by `pdfPageSentences` from PDF.js text items
 *   (soft line breaks become a single space; empty runs are skipped). They are
 *   the selected sentence span, never a narration chunk.
 * - `quote` is the canonical bounded prefix of the selected sentence: exactly
 *   `min(64, end - start)` UTF-16 code units. A long sentence is never
 *   serialized whole. The prefix corroborates the start of the span; it does
 *   not prove the rest of the sentence is unchanged (see Limitations).
 *
 * ## Validation
 *
 * `decodePdfAnchor` requires the known version (3), a matching lowercase
 * 64-character hex source hash, a page within the known page count, a
 * well-formed span and the canonical `min(64, end - start)` quote length. It
 * does not inspect page text because it has none. `resolvePdfAnchor` then
 * validates the current source span against caller-provided page sentences: an
 * anchor resolves when exactly one sentence has the same `start`, `end` and
 * exact bounded prefix. An anchor saved before pages were split into blocks
 * resolves to the shorter sentence at the same `start` whose text begins its
 * quote. Zero matches (changed text, wrong page, missing offset) and multiple
 * matches (ambiguous duplicates) both reject. There is no nearest-match,
 * first-sentence or fuzzy fallback.
 *
 * ## Limitations
 *
 * - Anchors survive a re-render only while the normalized page text is
 *   identical. Different PDF.js item fragmentation is fine because
 *   `pdfPageSentences` normalizes it, but changed text, normalization rules or
 *   page count is not recoverable from an anchor.
 * - A bounded prefix cut may land inside a UTF-16 surrogate pair. That is safe
 *   because the same deterministic slice is recomputed on resolve; the quote is
 *   never used as display text.
 * - The bounded prefix only covers the first `min(64, end - start)` UTF-16 code
 *   units. A change confined to the tail of a long sentence that keeps the same
 *   length and span is not detected: the anchor still resolves to the same
 *   range. Callers that need the whole sentence must compare its text.
 * - These functions are read-only and side-effect free. They do not migrate old
 *   locators, persist anything, write SQLite or touch saved user data. Callers
 *   own storage and must supply the current page's sentences.
 */

/** Known locator version for PDF text anchors. */
export const PDF_ANCHOR_VERSION = 3;

/** Bounded prefix length, in UTF-16 code units, for the validating quote. */
export const PDF_ANCHOR_QUOTE_LIMIT = 64;

/** Upper bound for a serialized locator; anything larger is rejected unparsed. */
const LOCATOR_LIMIT = 4096;

/** Shared PDF sentence shape, structurally compatible with `pdfPageSentences`. */
export type PdfSentence = { text: string; start: number; end: number };

/** Decoded version-3 PDF text anchor. */
export type PdfTextAnchor = {
  hash: string;
  page: number;
  start: number;
  end: number;
  quote: string;
};

/** Caller-provided page whose sentences were produced by `pdfPageSentences`. */
export type PdfPageText<S extends PdfSentence = PdfSentence> = {
  page: number;
  sentences: readonly S[];
};

const invalid = () => new Error("The saved PDF text position is invalid.");
const mismatch = () => new Error("The saved PDF sentence no longer matches this page.");
const ambiguous = () => new Error("The saved PDF sentence is ambiguous on this page.");
const wrongPage = () => new Error("The saved PDF sentence belongs to a different page.");

/** Lowercase 64-character hexadecimal BLAKE3 content hash. */
function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isSafeOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Exact bounded prefix used as the validating quote for a sentence. */
function quoteOf(text: string): string {
  return text.slice(0, PDF_ANCHOR_QUOTE_LIMIT);
}

/**
 * Encode one selected sentence as a version-3 PDF text locator.
 *
 * `sentence` comes from `pdfPageSentences`, so `text` is exactly the
 * `start`/`end` span. Only the bounded prefix is stored, never the full text.
 * Invalid input throws instead of emitting an anchor that cannot resolve.
 */
export function encodePdfAnchor(hash: string, page: number, sentence: PdfSentence): string {
  if (!isHash(hash)) throw invalid();
  if (!isSafeOffset(page) || page < 1) throw invalid();
  if (
    !sentence ||
    typeof sentence.text !== "string" ||
    !isSafeOffset(sentence.start) ||
    !isSafeOffset(sentence.end) ||
    sentence.start >= sentence.end ||
    sentence.end - sentence.start !== sentence.text.length
  )
    throw invalid();
  return JSON.stringify({
    kind: "pdf-text",
    hash,
    page,
    start: sentence.start,
    end: sentence.end,
    quote: quoteOf(sentence.text),
  } satisfies Record<string, string | number>);
}

/**
 * Decode a stored locator, failing closed on any mismatch.
 *
 * `version` is the persisted locator version and must equal
 * {@link PDF_ANCHOR_VERSION}; `hash` is the imported source hash; `pageCount`
 * bounds `page`. The span is range-validated here; matching against actual page
 * text is {@link resolvePdfAnchor}'s job.
 */
export function decodePdfAnchor(
  locator: string | null,
  version: number,
  hash: string,
  pageCount: number,
): PdfTextAnchor {
  if (!locator || locator.length > LOCATOR_LIMIT || version !== PDF_ANCHOR_VERSION) throw invalid();
  if (!isHash(hash)) throw invalid();
  if (!isSafeOffset(pageCount) || pageCount < 1) throw invalid();

  let parsed: unknown;
  try {
    parsed = JSON.parse(locator);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();

  const anchor = parsed as Record<string, unknown>;
  if (
    anchor.kind !== "pdf-text" ||
    anchor.hash !== hash ||
    !isSafeOffset(anchor.page) ||
    anchor.page < 1 ||
    anchor.page > pageCount ||
    !isSafeOffset(anchor.start) ||
    !isSafeOffset(anchor.end) ||
    anchor.start >= anchor.end ||
    typeof anchor.quote !== "string" ||
    anchor.quote.length !== Math.min(PDF_ANCHOR_QUOTE_LIMIT, anchor.end - anchor.start)
  )
    throw invalid();

  return {
    hash: anchor.hash,
    page: anchor.page,
    start: anchor.start,
    end: anchor.end,
    quote: anchor.quote,
  };
}

/**
 * Resolve a decoded anchor to its exact on-page sentence using the caller's
 * current page sentences (from `pdfPageSentences`). The anchor's page must be
 * the page supplied, and exactly one sentence must match the stored span and
 * exact bounded prefix. Anything else throws; there is no fallback.
 *
 * Returns the caller's actual matched sentence object, so its current PDF.js
 * item endpoints (`from`/`to`) stay attached and are usable without a second
 * search. Those endpoints reflect the current fragmentation, not the encoded
 * source. Only the bounded prefix is checked, so an edit confined to the tail
 * of a long sentence with the same span still resolves.
 */
export function resolvePdfAnchor<S extends PdfSentence>(
  anchor: PdfTextAnchor,
  page: PdfPageText<S>,
): S {
  if (
    !anchor ||
    !isHash(anchor.hash) ||
    !isSafeOffset(anchor.page) ||
    anchor.page < 1 ||
    !isSafeOffset(anchor.start) ||
    !isSafeOffset(anchor.end) ||
    anchor.start >= anchor.end ||
    typeof anchor.quote !== "string" ||
    anchor.quote.length !== Math.min(PDF_ANCHOR_QUOTE_LIMIT, anchor.end - anchor.start)
  )
    throw invalid();
  if (!page || !isSafeOffset(page.page) || !Array.isArray(page.sentences)) throw invalid();
  if (page.page !== anchor.page) throw wrongPage();

  let matches = page.sentences.filter(
    (sentence) =>
      sentence.start === anchor.start &&
      sentence.end === anchor.end &&
      quoteOf(sentence.text) === anchor.quote,
  );
  // An anchor saved before block boundaries spans several of today's sentences:
  // take the one at its start, which its quote must still begin with.
  if (matches.length === 0) {
    matches = page.sentences.filter(
      (sentence) =>
        sentence.start === anchor.start &&
        sentence.end < anchor.end &&
        anchor.quote.startsWith(quoteOf(sentence.text)),
    );
  }
  if (matches.length === 0) throw mismatch();
  if (matches.length > 1) throw ambiguous();

  const [match] = matches;
  return match;
}
