import {
  COVER_THUMBNAIL_EDGE,
  COVER_THUMBNAIL_MIME,
  type CoverThumbnail,
  encodeCanvasThumbnail,
} from "../components/library/cover-thumbnail";
import { PdfDocumentSession } from "./document";

/** Identity of the saved PDF whose first page supplies the cached cover. */
export type PdfCoverBook = { id: number; contentHash: string };

/** Reads a previously stored bounded WebP thumbnail for one library record. */
export type PdfCoverCacheReader = (
  id: number,
  contentHash: string,
) => Promise<CoverThumbnail | null>;

/** Stores one bounded WebP thumbnail for one library record. */
export type PdfCoverCacheWriter = (
  id: number,
  contentHash: string,
  thumbnail: CoverThumbnail,
) => Promise<void>;

/** The subset of {@link PdfDocumentSession} a cover render needs. */
export type PdfCoverSession = {
  pageCount: number;
  paintPageThumbnail: (
    pageNumber: number,
    canvas: HTMLCanvasElement,
    maxEdge: number,
  ) => Promise<unknown>;
  destroy: () => Promise<void>;
};

/** Test seam for the lazily imported PDF.js renderer. */
export type PdfCoverSessionOpener = (
  source: number[] | Uint8Array | ArrayBuffer,
) => Promise<PdfCoverSession>;

/**
 * Collaborators the library card already owns for typed IPC and card identity.
 *
 * The reader and writer must resolve through the shared cover-cache commands;
 * `stillCurrent` is captured from the card's book identity so a render that
 * finishes after a card reused its component never stores or shows stale art.
 */
export type PdfFirstPageCoverDeps = {
  readCache: PdfCoverCacheReader;
  writeCache: PdfCoverCacheWriter;
  readSource: (id: number) => Promise<number[] | Uint8Array | ArrayBuffer>;
  stillCurrent: () => boolean;
  /** Test seam; production resolves the packaged PDF.js worker lazily. */
  openSession?: PdfCoverSessionOpener;
};

function isWebpThumbnail(thumbnail: CoverThumbnail | null): thumbnail is CoverThumbnail {
  return thumbnail?.mimeType === COVER_THUMBNAIL_MIME && thumbnail.bytes.byteLength > 0;
}

async function readCachedThumbnail(
  book: PdfCoverBook,
  deps: PdfFirstPageCoverDeps,
): Promise<CoverThumbnail | null> {
  try {
    const cached = await deps.readCache(book.id, book.contentHash);
    return isWebpThumbnail(cached) ? cached : null;
  } catch {
    return null;
  }
}

async function writeCachedThumbnail(
  book: PdfCoverBook,
  deps: PdfFirstPageCoverDeps,
  thumbnail: CoverThumbnail,
): Promise<void> {
  try {
    await deps.writeCache(book.id, book.contentHash, thumbnail);
  } catch {
    // The cache is best effort; the card can still show this thumbnail.
  }
}

/**
 * Renders physical page one of a PDF into a bounded offscreen canvas and
 * encodes it with the shared WebP contract.
 *
 * The renderer module is loaded lazily by {@link PdfDocumentSession.open}; the
 * viewport is scaled before the canvas is allocated, so no full-size page or
 * text layer is ever created. The worker and page resources are released on
 * success and on every failure path.
 */
export async function renderPdfFirstPageCover(
  source: number[] | Uint8Array | ArrayBuffer,
  openSession: PdfCoverSessionOpener = PdfDocumentSession.open,
): Promise<CoverThumbnail | null> {
  let session: PdfCoverSession | undefined;
  try {
    session = await openSession(source);
    if (session.pageCount < 1) return null;
    const canvas = document.createElement("canvas");
    const painted = await session.paintPageThumbnail(1, canvas, COVER_THUMBNAIL_EDGE);
    if (!painted) return null;
    if (canvas.width > COVER_THUMBNAIL_EDGE || canvas.height > COVER_THUMBNAIL_EDGE) return null;
    return await encodeCanvasThumbnail(canvas);
  } catch {
    return null;
  } finally {
    try {
      await session?.destroy();
    } catch {
      // Disposal is best effort and must not mask the cover result.
    }
  }
}

/**
 * Loads a PDF cover thumbnail from the shared cache, or produces it from the
 * stored source and stores it while the card identity still matches.
 *
 * A cache hit never reads the source and never opens the PDF renderer. On a
 * miss the source is fetched by library ID and only physical page one is
 * rendered. A render that completes after the card identity changed is neither
 * stored nor returned.
 */
export async function loadPdfCoverThumbnail(
  book: PdfCoverBook,
  deps: PdfFirstPageCoverDeps,
): Promise<CoverThumbnail | null> {
  const cached = await readCachedThumbnail(book, deps);
  if (cached) return cached;
  if (!deps.stillCurrent()) return null;

  let source: number[] | Uint8Array | ArrayBuffer;
  try {
    source = await deps.readSource(book.id);
  } catch {
    return null;
  }
  if (!deps.stillCurrent()) return null;

  const thumbnail = await renderPdfFirstPageCover(source, deps.openSession);
  if (!thumbnail || !deps.stillCurrent()) return null;

  await writeCachedThumbnail(book, deps, thumbnail);
  return thumbnail;
}
