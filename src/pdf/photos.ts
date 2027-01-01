/**
 * Finds the photos of a painted PDF page, so the dark theme can invert the paper
 * and leave them alone.
 *
 * PDF.js has its own image recorder, but it misplaces images inside transparency
 * groups. The page's operator list has every position, so this walks it instead.
 */

/** A rectangle as fractions of the page: left, top, right, bottom. */
export type Box = readonly [left: number, top: number, right: number, bottom: number];

type Matrix = readonly number[];

/** A clip path that is not just an upright rectangle. */
type Shape = { path: ArrayLike<number>; matrix: Matrix; evenOdd: boolean };

/** One painted image: `matrix` maps the unit square onto fractions of the page. */
export type Placement = {
  box: Box;
  matrix: Matrix;
  shapes: readonly Shape[];
  /** PDF.js id of the decoded image, or the image itself. */
  source: unknown;
};

/** An image's own transparency; `smooth` when it must never show as hard pixels. */
type Cutout = { canvas: HTMLCanvasElement; width: number; height: number; smooth: boolean };

/** The part of an image that shows. */
type Part = Pick<Placement, "matrix" | "shapes"> & { cutout?: Cutout };

/** A picture on a page, whole even when the PDF stores it in tiles. */
export type Picture = { box: Box; parts: readonly Part[] };

/** A painted page and its exact size: its canvas is cut down to whole pixels. */
export type PaintedPage = { canvas: HTMLCanvasElement; width: number; height: number };

/** Where PDF.js keeps decoded images. */
type ImageStore = {
  get(id: string, callback: (data: unknown) => void): unknown;
  delete(id: string): boolean;
};

/** How PDF.js writes the steps of a path. */
const PATH = { move: 0, line: 1, curve: 2, quadratic: 3, close: 4 } as const;

/** The PDF.js operators that place, crop, or paint an image. */
export type ImageOperators = Record<
  | "save"
  | "restore"
  | "transform"
  | "clip"
  | "eoClip"
  | "constructPath"
  | "beginGroup"
  | "endGroup"
  | "paintFormXObjectBegin"
  | "paintFormXObjectEnd"
  | "paintImageXObject"
  | "paintInlineImageXObject"
  | "paintInlineImageXObjectGroup"
  | "paintImageXObjectRepeat",
  number
>;

type OperatorList = { fnArray: readonly number[]; argsArray: readonly unknown[] };

/** Pictures smaller than this part of the page are icons, rules, or letters. */
const MIN_EDGE = 0.03;

/** Tiles of one picture may miss each other by this part of the page. */
const TILE_GAP = 0.002;

/** Beyond this many images a page is a mosaic, not a page with photos. */
const MAX_IMAGES = 2000;

/** Longest edge of the sample a picture is judged by. */
const SAMPLE_EDGE = 128;

/** Longest edge kept of an image's transparency. */
const CUTOUT_EDGE = 1024;

const BRIGHTNESS_STEPS = 20;
/** Steps of brightness one sheet of paper covers, shadows included. */
const PAPER_STEPS = 4;
/** Paper is never darker than this step. */
const DARKEST_PAPER = 12;
/** Ink is never brighter than this step. */
const BRIGHTEST_INK = 2;

function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

/** Upright bounds of a transformed rectangle. */
function bounds([x0, y0, x1, y1]: readonly number[], matrix: Matrix): Box {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ]) {
    xs.push(matrix[0] * x + matrix[2] * y + matrix[4]);
    ys.push(matrix[1] * x + matrix[3] * y + matrix[5]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function intersect(a: Box, b: Box): Box {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

/** True when a path is an upright rectangle on the page, which its bounds describe. */
function isUpright(path: ArrayLike<number>, area: Box, [a, b, c, d]: Matrix): boolean {
  if ((b !== 0 || c !== 0) && (a !== 0 || d !== 0)) return false;
  const near = (one: number, two: number) => Math.abs(one - two) < 1e-3;
  for (let at = 0; at < path.length; ) {
    const step = path[at];
    if (step === PATH.close) {
      at += 1;
      continue;
    }
    if (step !== PATH.move && step !== PATH.line) return false;
    const [x, y] = [path[at + 1], path[at + 2]];
    const corner = (near(x, area[0]) || near(x, area[2])) && (near(y, area[1]) || near(y, area[3]));
    if (!corner) return false;
    at += 3;
  }
  return true;
}

/** Every image a page paints, cropped to what its clip paths leave visible. */
export function placeImages(
  list: OperatorList,
  ops: ImageOperators,
  view: { transform: Matrix; width: number; height: number },
): Placement[] {
  const placements: Placement[] = [];
  const stack: { matrix: Matrix; clip: Box; shapes: readonly Shape[] }[] = [];
  let matrix = multiply([1 / view.width, 0, 0, 1 / view.height, 0, 0], view.transform);
  let clip: Box = [0, 0, 1, 1];
  let shapes: readonly Shape[] = [];
  let clipping: number | undefined;
  // A soft mask is painted like a page, but only its shape is used.
  let masks = 0;

  const save = () => stack.push({ matrix, clip, shapes });
  const restore = () => {
    const last = stack.pop();
    if (last) ({ matrix, clip, shapes } = last);
  };
  const paint = (source: unknown, placement: Matrix) => {
    const box = intersect(bounds([0, 0, 1, 1], placement), clip);
    if (masks > 0 || box[0] >= box[2] || box[1] >= box[3]) return;
    placements.push({ box, matrix: placement, shapes, source });
  };

  for (const [index, operator] of list.fnArray.entries()) {
    const args = (list.argsArray[index] ?? []) as unknown[];
    switch (operator) {
      case ops.save:
        save();
        break;
      case ops.restore:
      case ops.paintFormXObjectEnd:
        restore();
        break;
      case ops.transform:
        matrix = multiply(matrix, args as number[]);
        break;
      case ops.clip:
      case ops.eoClip:
        clipping = operator;
        break;
      case ops.constructPath: {
        const path = (args[1] as (ArrayLike<number> | null)[])[0];
        const area = args[2] as ArrayLike<number> | null;
        if (clipping !== undefined && path && area) {
          const local: Box = [area[0], area[1], area[2], area[3]];
          clip = intersect(clip, bounds(local, matrix));
          if (!isUpright(path, local, matrix)) {
            shapes = [...shapes, { path, matrix, evenOdd: clipping === ops.eoClip }];
          }
        }
        clipping = undefined;
        break;
      }
      case ops.beginGroup:
        if ((args[0] as { smask?: unknown }).smask) masks += 1;
        save();
        break;
      case ops.endGroup:
        if ((args[0] as { smask?: unknown }).smask) masks -= 1;
        restore();
        break;
      case ops.paintFormXObjectBegin: {
        const [placement, area] = args as [Matrix | null, Matrix | null];
        save();
        if (placement) matrix = multiply(matrix, placement);
        if (area) clip = intersect(clip, bounds(area, matrix));
        break;
      }
      case ops.paintImageXObject:
      case ops.paintInlineImageXObject:
        paint(args[0], matrix);
        break;
      case ops.paintInlineImageXObjectGroup:
        for (const { transform } of args[1] as { transform: Matrix }[]) {
          paint(undefined, multiply(matrix, transform));
        }
        break;
      case ops.paintImageXObjectRepeat: {
        const [id, scaleX, scaleY, positions] = args as [string, number, number, ArrayLike<number>];
        for (let at = 0; at < positions.length; at += 2) {
          paint(id, multiply(matrix, [scaleX, 0, 0, scaleY, positions[at], positions[at + 1]]));
        }
        break;
      }
    }
  }
  return placements;
}

/** True when two boxes share one whole edge, as the tiles of one picture do. */
function shareEdge(a: Box, b: Box): boolean {
  const meets = (one: number, two: number) => Math.abs(one - two) <= TILE_GAP;
  const sameRow = meets(a[1], b[1]) && meets(a[3], b[3]);
  const sameColumn = meets(a[0], b[0]) && meets(a[2], b[2]);
  return (
    (sameRow && (meets(a[2], b[0]) || meets(b[2], a[0]))) ||
    (sameColumn && (meets(a[3], b[1]) || meets(b[3], a[1])))
  );
}

/** Joins images that were stored as strips or tiles, so each picture is judged whole. */
export function joinTiles<T>(images: readonly { box: Box; parts: readonly T[] }[]) {
  let current = [...images];
  for (;;) {
    const joined: typeof current = [];
    for (const image of current) {
      const at = joined.findIndex((other) => shareEdge(other.box, image.box));
      const other = joined[at];
      if (!other) joined.push(image);
      else {
        const [a, b] = [other.box, image.box];
        joined[at] = {
          box: [
            Math.min(a[0], b[0]),
            Math.min(a[1], b[1]),
            Math.max(a[2], b[2]),
            Math.max(a[3], b[3]),
          ],
          parts: [...other.parts, ...image.parts],
        };
      }
    }
    if (joined.length === current.length) return joined;
    current = joined;
  }
}

/** The transparency of a decoded image, or nothing when it is opaque. */
function cutoutOf(image: unknown): Cutout | undefined {
  const { bitmap, data, kind, width, height, interpolate } = (image ?? {}) as {
    bitmap?: ImageBitmap;
    data?: Uint8ClampedArray;
    kind?: number;
    width: number;
    height: number;
    interpolate?: boolean;
  };
  let picture: CanvasImageSource | undefined = bitmap;
  // Only images of kind 3 (RGBA) carry transparency.
  if (!picture && data && kind === 3) {
    const whole = document.createElement("canvas");
    whole.width = width;
    whole.height = height;
    whole.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(data), width), 0, 0);
    picture = whole;
  }
  if (!picture) return undefined;
  const cutout = document.createElement("canvas");
  const shrink = Math.min(1, CUTOUT_EDGE / Math.max(width, height));
  cutout.width = Math.max(1, Math.round(width * shrink));
  cutout.height = Math.max(1, Math.round(height * shrink));
  const context = cutout.getContext("2d", { willReadFrequently: true });
  if (!context) return undefined;
  context.drawImage(picture, 0, 0, cutout.width, cutout.height);
  const pixels = context.getImageData(0, 0, cutout.width, cutout.height).data;
  for (let alpha = 3; alpha < pixels.length; alpha += 4) {
    if (pixels[alpha] < 250) {
      return { canvas: cutout, width, height, smooth: interpolate === true || shrink < 1 };
    }
  }
  return undefined;
}

/**
 * Turns the images of a page into its pictures, and lets go of the decoded images:
 * they were decoded for this list only, and the painted page has its own.
 */
export async function picturesOf(
  images: readonly Placement[],
  storeOf: (id: string) => ImageStore,
  isShared: (id: string) => boolean,
): Promise<Picture[]> {
  const cutouts = new Map<unknown, Cutout | undefined>();
  const pictures =
    images.length > MAX_IMAGES
      ? []
      : joinTiles(images.map((image) => ({ box: image.box, parts: [image] }))).filter(
          ({ box }) => box[2] - box[0] >= MIN_EDGE && box[3] - box[1] >= MIN_EDGE,
        );
  const used = new Set(pictures.flatMap(({ parts }) => parts.map(({ source }) => source)));
  await Promise.all(
    [...new Set(images.map(({ source }) => source))].map(async (source) => {
      if (typeof source !== "string") {
        if (used.has(source)) cutouts.set(source, cutoutOf(source));
        return;
      }
      const store = storeOf(source);
      const image = await new Promise<unknown>((resolve) => void store.get(source, resolve));
      if (used.has(source)) cutouts.set(source, cutoutOf(image));
      if (isShared(source)) return;
      store.delete(source);
      (image as { bitmap?: ImageBitmap } | null)?.bitmap?.close();
    }),
  );
  return pictures.map(({ box, parts }) => ({
    box,
    parts: parts.map(({ matrix, shapes, source }) => ({
      matrix,
      shapes,
      cutout: cutouts.get(source),
    })),
  }));
}

/** How many visible pixels have each step of brightness, darkest first. */
function brightnessOf(pixels: Uint8ClampedArray): { steps: number[]; visible: number } {
  const steps = new Array<number>(BRIGHTNESS_STEPS).fill(0);
  let visible = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] < 128) continue;
    const brightness =
      (0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2]) / 256;
    steps[Math.floor(brightness * BRIGHTNESS_STEPS)] += 1;
    visible += 1;
  }
  return { steps, visible };
}

const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);

/**
 * True unless one light tone covers most of these RGBA pixels. A scanned page, a
 * chart, or a logo on white is paper, and turns dark with the rest of the page.
 */
export function isPhoto(pixels: Uint8ClampedArray): boolean {
  const { steps, visible } = brightnessOf(pixels);
  if (visible === 0) return false;
  for (let first = DARKEST_PAPER; first <= BRIGHTNESS_STEPS - PAPER_STEPS; first += 1) {
    if (total(steps.slice(first, first + PAPER_STEPS)) > visible / 2) return false;
  }
  return true;
}

/** True for a black drawing: cut out of its paper, it would vanish on a dark page. */
export function isInk(pixels: Uint8ClampedArray): boolean {
  const { steps, visible } = brightnessOf(pixels);
  return total(steps.slice(0, BRIGHTEST_INK + 1)) > visible * 0.8;
}

/** Whole pixels around a box. */
function areaOf(box: Box, { canvas, width, height }: PaintedPage) {
  const x = Math.max(0, Math.floor(box[0] * width + 0.01));
  const y = Math.max(0, Math.floor(box[1] * height + 0.01));
  return {
    x,
    y,
    width: Math.min(canvas.width, Math.ceil(box[2] * width - 0.01)) - x,
    height: Math.min(canvas.height, Math.ceil(box[3] * height - 0.01)) - y,
  };
}

type Area = ReturnType<typeof areaOf>;

function trace(context: CanvasRenderingContext2D, path: ArrayLike<number>): void {
  context.beginPath();
  for (let at = 0; at < path.length; ) {
    const step = path[at];
    const [a, b, c, d, e, f] = Array.from({ length: 6 }, (_, next) => path[at + 1 + next]);
    if (step === PATH.move) context.moveTo(a, b);
    else if (step === PATH.line) context.lineTo(a, b);
    else if (step === PATH.curve) context.bezierCurveTo(a, b, c, d, e, f);
    else if (step === PATH.quadratic) context.quadraticCurveTo(a, b, c, d);
    else context.closePath();
    at += 1 + [2, 2, 6, 4, 0][step];
  }
}

/**
 * Draws a cutout over the unit square the way PDF.js draws its image: upright ones on
 * whole pixels, and strongly enlarged ones without smoothing. Otherwise their edges
 * would not match.
 */
function drawCutout(context: CanvasRenderingContext2D, cutout: Cutout): void {
  const { a, b, c, d, e, f } = context.getTransform();
  const enlarged = Math.max(Math.hypot(a, b) / cutout.width, Math.hypot(c, d) / cutout.height);
  context.imageSmoothingEnabled =
    cutout.smooth || enlarged <= (window.devicePixelRatio || 1) * (96 / 72);
  const snap = (from: number, length: number) => {
    const start = Math.round(from);
    return [Math.round(from + length) - start || Math.sign(length), start];
  };
  if (b === 0 && c === 0) {
    const [[width, x], [height, y]] = [snap(e, a), snap(f, d)];
    context.setTransform(width, 0, 0, height, x, y);
  } else if (a === 0 && d === 0) {
    const [[width, x], [height, y]] = [snap(e, c), snap(f, b)];
    context.setTransform(0, height, width, 0, x, y);
  }
  // Images hang from the top of the unit square, whose y axis points up.
  context.transform(1, 0, 0, -1, 0, 1);
  context.drawImage(cutout.canvas, 0, 0, 1, 1);
}

/**
 * Copies one picture from the page, `scale` times its size and without the paper
 * its frame or its own transparency leaves visible.
 */
function cutPicture(
  page: PaintedPage,
  { box, parts }: Picture,
  area: Area,
  options: { scale: number; inset: number; transparency: boolean },
): CanvasRenderingContext2D | null {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(area.width * options.scale));
  canvas.height = Math.max(1, Math.round(area.height * options.scale));
  const context = canvas.getContext("2d", { willReadFrequently: options.scale < 1 });
  if (!context) return null;
  const { width, height } = canvas;
  // Maps fractions of the page onto this canvas, pulled in by `inset` pixels.
  const [shrinkX, shrinkY] = [1 - (2 * options.inset) / width, 1 - (2 * options.inset) / height];
  const [scaleX, scaleY] = [(width / area.width) * shrinkX, (height / area.height) * shrinkY];
  const base = [
    page.width * scaleX,
    0,
    0,
    page.height * scaleY,
    options.inset - area.x * scaleX,
    options.inset - area.y * scaleY,
  ];
  const place = (matrix: Matrix) => {
    const [a, b, c, d, e, f] = multiply(base, matrix);
    context.setTransform(a, b, c, d, e, f);
  };
  context.save();
  place([box[2] - box[0], 0, 0, box[3] - box[1], box[0], box[1]]);
  context.beginPath();
  context.rect(0, 0, 1, 1);
  context.clip();
  for (const { matrix, shapes, cutout } of parts) {
    context.save();
    for (const shape of shapes) {
      place(shape.matrix);
      trace(context, shape.path);
      context.clip(shape.evenOdd ? "evenodd" : "nonzero");
    }
    if (cutout && options.transparency) {
      place(matrix);
      drawCutout(context, cutout);
    } else {
      place(matrix);
      context.fillRect(0, 0, 1, 1);
    }
    context.restore();
  }
  context.restore();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalCompositeOperation = "source-in";
  // Smoothing would blend print into the paper and hide both.
  context.imageSmoothingEnabled = false;
  context.drawImage(page.canvas, area.x, area.y, area.width, area.height, 0, 0, width, height);
  return context;
}

/**
 * Copies a picture that fades into the page through its own transparency. The page
 * shows it mixed with white paper there, so the paper is taken out of each color.
 */
function cutFaded(page: PaintedPage, picture: Picture, area: Area): HTMLCanvasElement | null {
  const { width, height } = area;
  const options = { scale: 1, inset: 0, transparency: true };
  const mask = cutPicture(page, picture, area, options);
  const source = page.canvas.getContext("2d");
  if (!mask || !source) return null;
  const image = source.getImageData(area.x, area.y, width, height);
  const cut = mask.getImageData(0, 0, width, height).data;
  const pixels = image.data;
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = cut[index + 3];
    // Covers more than the picture did: the inverted page below is light where it fades.
    pixels[index + 3] = 255 - (255 - alpha) ** 2 / 255;
    if (alpha === 0 || alpha === 255) continue;
    for (let channel = index; channel < index + 3; channel += 1) {
      // The array clamps colors that rounding pushes out of range.
      pixels[channel] = 255 - ((255 - pixels[channel]) * 255) / alpha;
    }
  }
  mask.putImageData(image, 0, 0);
  return mask.canvas;
}

/** Chooses the photos among the pictures of a painted page. */
export function photosOf(page: PaintedPage, pictures: readonly Picture[]): Picture[] {
  return pictures.filter((picture) => {
    const area = areaOf(picture.box, page);
    const scale = Math.min(1, SAMPLE_EDGE / Math.max(area.width, area.height));
    const read = (transparency: boolean) => {
      const sample = cutPicture(page, picture, area, { scale, inset: 0, transparency });
      return sample?.getImageData(0, 0, sample.canvas.width, sample.canvas.height).data;
    };
    // Judged on its paper: a logo on white belongs to the page, cut out or not.
    const whole = read(false);
    if (!whole || !isPhoto(whole)) return false;
    const cut = picture.parts.some(({ cutout }) => cutout) ? read(true) : undefined;
    return !cut || !isInk(cut);
  });
}

/** Copies the photos of `page` onto `layer`, which lies over it. */
export function paintPhotos(
  page: PaintedPage,
  layer: HTMLCanvasElement,
  photos: readonly Picture[],
): void {
  // Without photos the layer keeps no pixels in memory.
  layer.width = photos.length ? page.canvas.width : 0;
  layer.height = photos.length ? page.canvas.height : 0;
  const context = photos.length ? layer.getContext("2d") : null;
  for (const photo of photos) {
    const area = areaOf(photo.box, page);
    if (!context) break;
    const { x, y, width, height } = area;
    if (photo.parts.some(({ cutout }) => cutout)) {
      const faded = cutFaded(page, photo, area);
      if (faded) context.drawImage(faded, x, y);
      continue;
    }
    const cut = cutPicture(page, photo, area, { scale: 1, inset: 1, transparency: true })?.canvas;
    if (!cut) continue;
    // A little wider first: where the photo blends into the paper, its own colours
    // must cover the page, or the inverted blend would show as a light frame.
    context.drawImage(cut, x - 2, y - 2, width + 4, height + 4);
    context.drawImage(cut, x, y);
  }
}
