import { describe, expect, it } from "vitest";
import { type Box, type ImageOperators, isInk, isPhoto, joinTiles, placeImages } from "./photos";

const OPS: ImageOperators = {
  save: 1,
  restore: 2,
  transform: 3,
  clip: 4,
  eoClip: 5,
  constructPath: 6,
  beginGroup: 7,
  endGroup: 8,
  paintFormXObjectBegin: 9,
  paintFormXObjectEnd: 10,
  paintImageXObject: 11,
  paintInlineImageXObject: 12,
  paintInlineImageXObjectGroup: 13,
  paintImageXObjectRepeat: 14,
};

/** A 100 x 200 page; PDF counts upwards from the bottom, the screen downwards. */
const VIEW = { transform: [1, 0, 0, -1, 0, 200], width: 100, height: 200 };

type Operation = [name: keyof ImageOperators, ...args: unknown[]];

function place(...operations: Operation[]) {
  const list = {
    fnArray: operations.map(([name]) => OPS[name]),
    argsArray: operations.map(([, ...args]) => args),
  };
  return placeImages(list, OPS, VIEW);
}

function boxes(...operations: Operation[]): number[][] {
  return place(...operations).map(({ box }) => box.map((edge) => Math.round(edge * 1000) / 1000));
}

/** A closed path through these points, as PDF.js writes it. */
function polygon(...points: [x: number, y: number][]): Float32Array {
  return new Float32Array([...points.flatMap(([x, y], at) => [at === 0 ? 0 : 1, x, y]), 4]);
}

describe("placeImages", () => {
  it("places an image by its transform, and forgets the transform after a restore", () => {
    expect(
      boxes(
        ["save"],
        ["transform", 50, 0, 0, 100, 10, 80],
        ["paintImageXObject", "a"],
        ["restore"],
        ["transform", 10, 0, 0, 20, 0, 0],
        ["paintInlineImageXObject", {}],
      ),
    ).toEqual([
      [0.1, 0.1, 0.6, 0.6],
      [0, 0.9, 0.1, 1],
    ]);
  });

  it("follows forms and transparency groups, but not the shapes of soft masks", () => {
    expect(
      boxes(
        ["beginGroup", { smask: null }],
        ["paintFormXObjectBegin", [1, 0, 0, 1, 20, 40], [0, 0, 100, 100]],
        ["transform", 10, 0, 0, 20, 0, 0],
        ["paintImageXObject", "a"],
        ["paintFormXObjectEnd"],
        ["endGroup", { smask: null }],
        ["beginGroup", { smask: {} }],
        ["paintImageXObject", "a"],
        ["endGroup", { smask: {} }],
      ),
    ).toEqual([[0.2, 0.7, 0.3, 0.8]]);
  });

  it("crops to the clip path and drops what the clip hides", () => {
    expect(
      boxes(
        ["save"],
        ["clip"],
        ["constructPath", 28, [polygon([0, 0], [25, 0], [25, 50], [0, 50])], [0, 0, 25, 50]],
        ["save"],
        ["transform", 100, 0, 0, 200, 0, 0],
        ["paintImageXObject", "a"],
        ["restore"],
        ["transform", 10, 0, 0, 10, 60, 100],
        ["paintImageXObject", "b"],
      ),
    ).toEqual([[0, 0.75, 0.25, 1]]);
  });

  it("keeps the frame only when it is more than an upright rectangle", () => {
    const framed = (path: Float32Array, turn = [1, 0, 0, 1, 0, 0]) =>
      place(
        ["save"],
        ["transform", ...turn],
        ["eoClip"],
        ["constructPath", 28, [path], [0, 0, 50, 50]],
        ["paintImageXObject", "a"],
        ["restore"],
        ["paintImageXObject", "b"],
      ).map(({ shapes }) => shapes.map(({ evenOdd }) => evenOdd));
    const square = polygon([0, 0], [50, 0], [50, 50], [0, 50]);
    expect(framed(square)).toEqual([[], []]);
    expect(framed(square, [0, 1, -1, 0, 50, 0])).toEqual([[], []]);
    expect(framed(square, [0.8, 0.6, -0.6, 0.8, 50, 0])).toEqual([[true], []]);
    expect(framed(polygon([0, 0], [50, 0], [25, 50]))).toEqual([[true], []]);
    expect(framed(new Float32Array([0, 0, 0, 2, 0, 50, 50, 50, 50, 0, 4]))).toEqual([[true], []]);
  });

  it("finds every copy of a repeated image", () => {
    expect(
      boxes(
        ["paintImageXObjectRepeat", "a", 10, 20, [0, 0, 50, 100]],
        ["paintInlineImageXObjectGroup", {}, [{ transform: [10, 0, 0, 20, 90, 180] }]],
      ),
    ).toEqual([
      [0, 0.9, 0.1, 1],
      [0.5, 0.4, 0.6, 0.5],
      [0.9, 0, 1, 0.1],
    ]);
  });
});

function join(boxes: Box[]): Box[] {
  return joinTiles(boxes.map((box) => ({ box, parts: [box] }))).map(({ box }) => box);
}

describe("joinTiles", () => {
  it("joins the tiles of one picture", () => {
    const tiles: Box[] = [
      [0.1, 0.1, 0.3, 0.2],
      [0.3, 0.1, 0.5, 0.2],
      [0.1, 0.2, 0.3, 0.3],
      [0.3, 0.2, 0.5, 0.3],
    ];
    expect(join(tiles)).toEqual([[0.1, 0.1, 0.5, 0.3]]);
  });

  it("keeps separate pictures, and a picture on top of another, apart", () => {
    const separate: Box[] = [
      [0, 0, 1, 1],
      [0.1, 0.1, 0.3, 0.3],
      [0.3, 0.1, 0.6, 0.5],
      [0.7, 0.1, 0.9, 0.3],
    ];
    expect(join(separate)).toEqual(separate);
  });
});

/** RGBA pixels: each entry repeats one colour. */
function pixels(...runs: [count: number, r: number, g: number, b: number][]): Uint8ClampedArray {
  return new Uint8ClampedArray(
    runs.flatMap(([count, r, g, b]) => Array.from({ length: count }, () => [r, g, b, 255]).flat()),
  );
}

describe("isPhoto", () => {
  it.each([
    ["a scanned page", pixels([85, 250, 250, 250], [15, 10, 10, 10]), false],
    [
      "old, uneven paper",
      pixels([45, 235, 225, 200], [40, 215, 200, 170], [15, 60, 50, 40]),
      false,
    ],
    ["a chart on white", pixels([70, 255, 255, 255], [30, 200, 40, 40]), false],
    ["a dark photo", pixels([60, 40, 40, 50], [40, 120, 90, 80]), true],
    ["a bright photo", pixels([40, 230, 235, 250], [30, 150, 160, 120], [30, 90, 110, 60]), true],
    ["nothing visible", new Uint8ClampedArray(40), false],
  ])("%s", (_, data, photo) => {
    expect(isPhoto(data)).toBe(photo);
  });
});

describe("isInk", () => {
  it("tells a black drawing from a dark photo", () => {
    expect(isInk(pixels([90, 10, 10, 10], [10, 120, 120, 120]))).toBe(true);
    expect(isInk(pixels([60, 20, 20, 25], [40, 70, 60, 50]))).toBe(false);
  });
});
