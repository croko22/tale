import { describe, expect, it } from "vitest";
import { maskToAlpha } from "./soft-masks";

/** Alpha of each pixel after the mask is read by this rule. */
function alphas(pixels: number[][], luminosity: boolean, map: number[] | null = null): number[] {
  const data = new Uint8ClampedArray(pixels.flat());
  maskToAlpha(data, { luminosity, map });
  return pixels.map((_, index) => data[index * 4 + 3]);
}

const inverted = Array.from({ length: 256 }, (_, value) => 255 - value);

describe("maskToAlpha", () => {
  it("shows what a luminosity mask paints light", () => {
    const pixels = [
      [255, 255, 255, 255],
      [0, 0, 0, 255],
      [100, 100, 100, 255],
      [0, 255, 0, 255],
    ];
    expect(alphas(pixels, true)).toEqual([255, 0, 100, 150]);
  });

  it("treats what a luminosity mask leaves unpainted as black", () => {
    const pixels = [
      [0, 0, 0, 0],
      [255, 255, 255, 128],
    ];
    expect(alphas(pixels, true)).toEqual([0, 128]);
  });

  it("applies the transfer function of a mask", () => {
    expect(alphas([[255, 255, 255, 255]], true, inverted)).toEqual([0]);
    expect(alphas([[0, 0, 0, 40]], false, inverted)).toEqual([215]);
  });
});
