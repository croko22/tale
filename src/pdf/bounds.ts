/**
 * Pure, dependency-free bounds used by the PDF renderer.
 *
 * Keeping these here lets the layout and pixel budgets be exercised
 * deterministically without a real PDF.js worker or canvas.
 */

/**
 * Readable fallback layout scale used when a container or page width cannot be
 * measured. It is not a floor for a real fit: a wide page may need a smaller
 * scale to stay inside the available width (see {@link computeRenderScale}).
 */
export const MIN_RENDER_SCALE = 0.5;

/** Largest layout scale the renderer will use when fitting a page. */
export const MAX_RENDER_SCALE = 2.5;

/** Ceiling for the backing canvas, in device pixels, for one page. */
export const MAX_CANVAS_PIXELS = 4_000_000;

/** Upper bound for the device pixel ratio used to size a canvas. */
export const MAX_DEVICE_PIXEL_RATIO = 2;

/**
 * Conservative ceiling for a single backing-canvas axis, in device pixels.
 *
 * A long, thin page can stay inside {@link MAX_CANVAS_PIXELS} while one axis
 * still grows past the dimensions browsers reliably allocate. This bound keeps
 * that axis reasonable for every viewport shape.
 */
export const MAX_CANVAS_DIMENSION = 8192;

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Clamps a layout scale into the supported window. */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_RENDER_SCALE;
  return Math.min(MAX_RENDER_SCALE, Math.max(MIN_RENDER_SCALE, scale));
}

/**
 * Fits one PDF page (whose width at scale 1 is `pageWidth`) into the available
 * width.
 *
 * A page wider than twice the container needs a scale below
 * {@link MIN_RENDER_SCALE}. Clamping that fit up leaves the canvas wider than
 * the stage, so CSS shrinks the canvas while the selectable text layer keeps
 * the clamped scale and the glyphs no longer sit on their painted positions.
 * The real fit is therefore honoured below the minimum; only the maximum is
 * capped. An unmeasurable container or page keeps the readable fallback.
 */
export function computeRenderScale(availableWidth: number, pageWidth: number): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return MIN_RENDER_SCALE;
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return MIN_RENDER_SCALE;
  const fit = availableWidth / pageWidth;
  if (!Number.isFinite(fit) || fit <= 0) return MIN_RENDER_SCALE;
  return Math.min(MAX_RENDER_SCALE, fit);
}

/**
 * Returns the device pixel ratio to use for a page's backing canvas, bounded so
 * neither the total pixel budget nor either axis can be exceeded.
 *
 * Invalid viewport geometry throws before a caller can assign a canvas size;
 * a non-finite device pixel ratio is treated as the standard `1` ratio.
 */
export function boundedOutputScale(
  devicePixelRatio: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  if (!isPositiveFinite(viewportWidth) || !isPositiveFinite(viewportHeight)) {
    throw new RangeError("boundedOutputScale requires positive finite viewport dimensions");
  }

  const requested = Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  const base = Math.min(MAX_DEVICE_PIXEL_RATIO, Math.max(1, requested));

  // Keep each bound separate so extreme finite viewports never overflow the
  // area product before it can be compared with the pixel budget.
  const areaBound =
    Math.sqrt(MAX_CANVAS_PIXELS) / Math.sqrt(viewportWidth) / Math.sqrt(viewportHeight);
  const widthBound = MAX_CANVAS_DIMENSION / viewportWidth;
  const heightBound = MAX_CANVAS_DIMENSION / viewportHeight;

  // The consumer normalizes with max(1, floor(size * scale)); flooring only
  // shrinks each axis, while the one-pixel minimum is bounded by the axis cap.
  const scale = Math.min(base, areaBound, widthBound, heightBound);
  return Number.isFinite(scale) && scale > 0 ? scale : Number.MIN_VALUE;
}

export type RenderGate = {
  /** Starts a new render and returns its ticket. */
  next: () => number;
  /** True only for the most recently issued, uncancelled ticket. */
  isCurrent: (ticket: number) => boolean;
  /** Invalidates any in-flight render. */
  cancel: () => void;
};

/** Guards asynchronous renders so stale work can be discarded deterministically. */
export function createRenderGate(): RenderGate {
  let current = 0;
  return {
    next: () => {
      current += 1;
      return current;
    },
    isCurrent: (ticket: number) => ticket === current,
    cancel: () => {
      current += 1;
    },
  };
}
