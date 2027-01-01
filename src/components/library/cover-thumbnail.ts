/** Longest edge, in pixels, of a cached cover thumbnail. */
export const COVER_THUMBNAIL_EDGE = 256;
/** Largest encoded thumbnail payload accepted by the Rust cache. */
export const COVER_THUMBNAIL_MAX_BYTES = 256 * 1024;
/** WebP MIME type produced by canvas encoders and accepted by the cache. */
export const COVER_THUMBNAIL_MIME = "image/webp";
const QUALITY = 0.8;

/** Bounded thumbnail payload ready for the shared Rust cache. */
export type CoverThumbnail = {
  mimeType: typeof COVER_THUMBNAIL_MIME;
  bytes: Uint8Array;
};

/**
 * Resizes a source image so its longest edge fits the cache bound.
 *
 * Dimensions are rounded and never collapse to zero; already-small sources are
 * not upscaled.
 */
export function thumbnailSize(width: number, height: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, COVER_THUMBNAIL_EDGE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Whether this runtime can decode bitmaps and run a canvas encoder. */
export function canEncodeCoverThumbnails(): boolean {
  return typeof createImageBitmap === "function" && typeof document !== "undefined";
}

/**
 * Encodes an already-sized canvas as a bounded, lossy WebP thumbnail.
 *
 * This is the single encoder for renderers that can paint directly at the
 * thumbnail bound. The canvas must already fit the cache's longest edge; the
 * resulting payload must still be a non-empty WebP within the byte cap.
 */
export async function encodeCanvasThumbnail(
  canvas: HTMLCanvasElement,
): Promise<CoverThumbnail | null> {
  if (canvas.width <= 0 || canvas.height <= 0) return null;
  if (canvas.width > COVER_THUMBNAIL_EDGE || canvas.height > COVER_THUMBNAIL_EDGE) {
    return null;
  }
  try {
    const encoded = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, COVER_THUMBNAIL_MIME, QUALITY),
    );
    // Chrome/WebKit return another type when they cannot encode WebP; never
    // hand the cache a payload it would reject.
    if (
      !encoded ||
      encoded.type !== COVER_THUMBNAIL_MIME ||
      encoded.size === 0 ||
      encoded.size > COVER_THUMBNAIL_MAX_BYTES
    ) {
      return null;
    }
    return {
      mimeType: COVER_THUMBNAIL_MIME,
      bytes: new Uint8Array(await encoded.arrayBuffer()),
    };
  } catch {
    return null;
  }
}

/**
 * Re-encodes cover artwork as a genuinely resized, lossy WebP thumbnail.
 *
 * Returns `null` when the platform cannot encode WebP or the result is empty,
 * mistyped or over the cache payload bound. Encoding failures are expected on
 * some platforms; callers keep showing the original artwork.
 */
export async function encodeCoverThumbnail(source: Blob): Promise<CoverThumbnail | null> {
  if (!canEncodeCoverThumbnails()) return null;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(source);
    const size = thumbnailSize(bitmap.width, bitmap.height);
    if (size.width === 0 || size.height === 0) return null;
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    return await encodeCanvasThumbnail(canvas);
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
