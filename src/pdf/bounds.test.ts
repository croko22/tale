import { describe, expect, it } from "vitest";
import {
  boundedOutputScale,
  clampScale,
  computeRenderScale,
  createRenderGate,
  MAX_CANVAS_PIXELS,
  MAX_DEVICE_PIXEL_RATIO,
  MAX_RENDER_SCALE,
  MIN_RENDER_SCALE,
} from "./bounds";

describe("clampScale", () => {
  it("keeps a scale inside the supported window", () => {
    expect(clampScale(1)).toBe(1);
    expect(clampScale(MIN_RENDER_SCALE - 10)).toBe(MIN_RENDER_SCALE);
    expect(clampScale(MAX_RENDER_SCALE + 10)).toBe(MAX_RENDER_SCALE);
  });
});

describe("computeRenderScale", () => {
  it("fits a PDF page into the available width without upscaling past the cap", () => {
    expect(computeRenderScale(612, 612)).toBe(1);
    expect(computeRenderScale(306, 612)).toBe(MIN_RENDER_SCALE);
    expect(computeRenderScale(100_000, 612)).toBe(MAX_RENDER_SCALE);
  });

  it("fits a page wider than twice the container instead of clamping it up", () => {
    // A 3000pt-wide page in a ~120-900px stage needs a fit below MIN_RENDER_SCALE.
    expect(computeRenderScale(372, 3000)).toBeCloseTo(0.124, 6);
    expect(computeRenderScale(120, 3000)).toBeCloseTo(0.04, 10);
    expect(computeRenderScale(120, 3000)).toBeLessThan(MIN_RENDER_SCALE);
    // The exact fit keeps the painted page inside its available width.
    expect(3000 * computeRenderScale(372, 3000)).toBeCloseTo(372, 6);
  });

  it("falls back to a readable scale when the container has no measurable width", () => {
    expect(computeRenderScale(0, 612)).toBe(MIN_RENDER_SCALE);
    expect(computeRenderScale(Number.NaN, 612)).toBe(MIN_RENDER_SCALE);
  });
});

describe("boundedOutputScale", () => {
  it("honours the device pixel ratio up to the configured ceiling", () => {
    expect(boundedOutputScale(1, 612, 792)).toBe(1);
    expect(boundedOutputScale(1.5, 612, 792)).toBe(1.5);
    expect(boundedOutputScale(4, 612, 792)).toBe(MAX_DEVICE_PIXEL_RATIO);
  });

  it("shrinks the backing store so a single page never exceeds the pixel budget", () => {
    const ratio = boundedOutputScale(2, 4000, 4000);
    expect(ratio).toBeLessThan(MAX_DEVICE_PIXEL_RATIO);
    expect(4000 * 4000 * ratio * ratio).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
  });

  it("never returns a non-positive ratio", () => {
    expect(boundedOutputScale(0, 612, 792)).toBeGreaterThan(0);
  });
});

/** Conservative ceiling for one backing-canvas axis, in device pixels. */
const CANVAS_DIMENSION_CEILING = 8192;

function normalizedDimension(size: number, scale: number): number {
  return Math.max(1, Math.floor(size * scale));
}

describe("boundedOutputScale budgets", () => {
  it("keeps a large page inside the pixel budget after one-pixel normalization", () => {
    const width = 24_000;
    const height = 24_000;
    const scale = boundedOutputScale(2, width, height);
    const pixels = normalizedDimension(width, scale) * normalizedDimension(height, scale);
    expect(Number.isFinite(scale)).toBe(true);
    expect(scale).toBeGreaterThan(0);
    expect(pixels).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
  });

  it("bounds the long axis of a long, thin page without overflowing the minimum", () => {
    const scale = boundedOutputScale(2, 1, 1_000_000);
    const width = normalizedDimension(1, scale);
    const height = normalizedDimension(1_000_000, scale);
    expect(width).toBeGreaterThanOrEqual(1);
    expect(width).toBeLessThanOrEqual(CANVAS_DIMENSION_CEILING);
    expect(height).toBeLessThanOrEqual(CANVAS_DIMENSION_CEILING);
    expect(width * height).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
  });

  it("returns finite bounded dimensions for extreme but finite viewports", () => {
    const cases: ReadonlyArray<readonly [number, number]> = [
      [Number.MAX_VALUE, Number.MAX_VALUE],
      [1e308, 1],
      [Number.MIN_VALUE, Number.MIN_VALUE],
    ];
    for (const [viewportWidth, viewportHeight] of cases) {
      const scale = boundedOutputScale(2, viewportWidth, viewportHeight);
      const width = normalizedDimension(viewportWidth, scale);
      const height = normalizedDimension(viewportHeight, scale);
      expect(Number.isFinite(scale)).toBe(true);
      expect(scale).toBeGreaterThan(0);
      expect(Number.isFinite(width)).toBe(true);
      expect(Number.isFinite(height)).toBe(true);
      expect(width).toBeLessThanOrEqual(CANVAS_DIMENSION_CEILING);
      expect(height).toBeLessThanOrEqual(CANVAS_DIMENSION_CEILING);
      expect(width * height).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
    }
  });

  it("rejects invalid viewport geometry instead of sizing a canvas", () => {
    const cases: ReadonlyArray<readonly [number, number]> = [
      [0, 792],
      [612, 0],
      [-1, 792],
      [Number.NaN, 792],
      [612, Number.POSITIVE_INFINITY],
    ];
    for (const [viewportWidth, viewportHeight] of cases) {
      expect(() => boundedOutputScale(1, viewportWidth, viewportHeight)).toThrow(RangeError);
    }
  });

  it("keeps normal device pixel ratio behavior for ordinary viewports", () => {
    expect(boundedOutputScale(1, 612, 792)).toBe(1);
    expect(boundedOutputScale(2, 612, 792)).toBe(2);
    expect(boundedOutputScale(Number.NaN, 612, 792)).toBe(1);
    expect(boundedOutputScale(Number.POSITIVE_INFINITY, 612, 792)).toBe(1);
    expect(boundedOutputScale(-2, 612, 792)).toBe(1);
  });
});

describe("createRenderGate", () => {
  it("treats only the most recent ticket as current", () => {
    const gate = createRenderGate();
    const first = gate.next();
    const second = gate.next();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
  });

  it("invalidates pending work when cancelled", () => {
    const gate = createRenderGate();
    const ticket = gate.next();
    gate.cancel();
    expect(gate.isCurrent(ticket)).toBe(false);
  });
});
