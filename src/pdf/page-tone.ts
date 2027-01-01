import type { Box } from "./photos";

/** Longest edge of the sample; enough to tell paper from ink. */
const SAMPLE_EDGE = 64;

/** Brightness (0–1) below which inverting a page would not make it darker to read. */
const DEEP_BRIGHTNESS = 0.6;

/** True when most of the visible RGBA pixels are already dark or strongly coloured. */
export function isDeepPage(pixels: Uint8ClampedArray): boolean {
  let deep = 0;
  let visible = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] === 0) continue;
    const brightness =
      (0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2]) / 255;
    if (brightness < DEEP_BRIGHTNESS) deep += 1;
    visible += 1;
  }
  return deep > visible / 2;
}

/**
 * Judges the paper of a painted page from a small copy, so its size does not matter.
 * Photos are left out: a large dark one says nothing about the paper around it.
 */
export function isDeepCanvas(canvas: HTMLCanvasElement, photos: readonly Box[] = []): boolean {
  const shrink = Math.min(1, SAMPLE_EDGE / Math.max(canvas.width, canvas.height));
  const sample = document.createElement("canvas");
  sample.width = Math.max(1, Math.round(canvas.width * shrink));
  sample.height = Math.max(1, Math.round(canvas.height * shrink));
  const { width, height } = sample;
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return false;
  context.drawImage(canvas, 0, 0, width, height);
  for (const [left, top, right, bottom] of photos) {
    const x = Math.floor(left * width);
    const y = Math.floor(top * height);
    context.clearRect(x, y, Math.ceil(right * width) - x, Math.ceil(bottom * height) - y);
  }
  return isDeepPage(context.getImageData(0, 0, width, height).data);
}
