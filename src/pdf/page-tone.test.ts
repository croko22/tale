import { describe, expect, it } from "vitest";
import { isDeepPage } from "./page-tone";

/** RGBA pixels: each entry repeats one colour. */
function pixels(...runs: [count: number, r: number, g: number, b: number][]): Uint8ClampedArray {
  return new Uint8ClampedArray(
    runs.flatMap(([count, r, g, b]) => Array.from({ length: count }, () => [r, g, b, 255]).flat()),
  );
}

describe("isDeepPage", () => {
  it.each([
    ["white paper with text", pixels([90, 255, 255, 255], [10, 0, 0, 0]), false],
    ["cream paper", pixels([100, 250, 240, 215]), false],
    ["pale yellow paper", pixels([100, 255, 240, 120]), false],
    ["a white page with a dark figure", pixels([60, 255, 255, 255], [40, 20, 20, 30]), false],
    ["red paper", pixels([90, 217, 38, 38], [10, 0, 0, 0]), true],
    ["green paper", pixels([100, 38, 178, 51]), true],
    ["a dark slide with white text", pixels([80, 16, 24, 60], [20, 255, 255, 255]), true],
    ["a page that is mostly a dark photo", pixels([60, 60, 50, 40], [40, 255, 255, 255]), true],
    ["no pixels", pixels(), false],
  ])("%s", (_, data, deep) => {
    expect(isDeepPage(data)).toBe(deep);
  });
});
