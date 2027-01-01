/**
 * Soft masks for browsers whose canvas has no `filter`, such as WebKitGTK. PDF.js turns
 * the brightness of a mask into transparency with a canvas filter; where the filter is
 * missing, everything behind the mask shows as one solid rectangle.
 *
 * PDF.js takes its canvases and filters from two replaceable factories. The ones here
 * name a rule in place of a filter, and convert the mask when it is drawn.
 */

/** How a mask becomes transparency: from its brightness or its alpha, then through a map. */
export type MaskRule = { luminosity: boolean; map: ArrayLike<number> | null };

type Scratch = { canvas: HTMLCanvasElement | null; context: CanvasRenderingContext2D | null };
type Converted = { key: string; canvas: HTMLCanvasElement };

/** Replaces the alpha of mask pixels with how much they let through. */
export function maskToAlpha(pixels: Uint8ClampedArray, { luminosity, map }: MaskRule): void {
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    // PDF weighs a mask's brightness like this, over black where nothing is painted.
    const light = 0.3 * pixels[index] + 0.59 * pixels[index + 1] + 0.11 * pixels[index + 2];
    const value = luminosity ? (light * alpha) / 255 : alpha;
    pixels[index + 3] = map ? map[Math.round(value)] : Math.round(value);
  }
}

/** PDF.js options that make soft masks work here; none where the canvas has filters. */
export function softMaskOptions(): { CanvasFactory?: object; FilterFactory?: object } {
  if ("filter" in CanvasRenderingContext2D.prototype) return {};
  const rules = new Map<string, MaskRule>();
  // A mask is drawn again for everything painted behind it, but never changes.
  const conversions = new WeakMap<HTMLCanvasElement, Converted>();

  const nameOf = (rule: MaskRule): string => {
    for (const [name, { luminosity, map }] of rules) {
      if (luminosity === rule.luminosity && map === rule.map) return name;
    }
    const name = `soft-mask-${rules.size}`;
    rules.set(name, rule);
    return name;
  };

  /** Part of a mask as transparency; it must lie within the mask. */
  const convert = (
    mask: HTMLCanvasElement,
    name: string,
    rule: MaskRule,
    [x, y, width, height]: number[],
  ): HTMLCanvasElement | null => {
    const key = [name, x, y, width, height].join();
    const known = conversions.get(mask);
    if (known?.key === key) return known.canvas;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const pixels = mask.getContext("2d")?.getImageData(x, y, width, height);
    const context = canvas.getContext("2d");
    if (!pixels || !context) return null;
    maskToAlpha(pixels.data, rule);
    context.putImageData(pixels, 0, 0);
    conversions.set(mask, { key, canvas });
    return canvas;
  };

  /** Makes a context apply the rule named by its `filter` to the mask it draws next. */
  const understandMasks = (context: CanvasRenderingContext2D): void => {
    const drawImage = context.drawImage.bind(context) as (...args: unknown[]) => void;
    context.drawImage = (...args: unknown[]) => {
      const name = context.filter;
      const rule = rules.get(name);
      if (!rule) {
        drawImage(...args);
        return;
      }
      // Without a real filter, `save` and `restore` do not keep this one apart.
      context.filter = "none";
      const mask = args[0] as HTMLCanvasElement;
      const [fromX, fromY, width, height, toX, toY] = args.slice(1) as number[];
      const left = Math.max(0, fromX);
      const top = Math.max(0, fromY);
      const right = Math.min(mask.width, fromX + width);
      const bottom = Math.min(mask.height, fromY + height);
      const canvas =
        right > left && bottom > top
          ? convert(mask, name, rule, [left, top, right - left, bottom - top])
          : null;
      // Drawn as "destination-in" inside a clip, so all around the mask is cleared too.
      if (canvas) drawImage(canvas, toX + left - fromX, toY + top - fromY);
      else context.clearRect(toX, toY, width, height);
    };
  };

  return {
    CanvasFactory: class {
      create(width: number, height: number): Scratch {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (context) understandMasks(context);
        return { canvas, context };
      }
      reset({ canvas }: Scratch, width: number, height: number): void {
        if (canvas) Object.assign(canvas, { width, height });
      }
      destroy(scratch: Scratch): void {
        if (scratch.canvas) Object.assign(scratch.canvas, { width: 0, height: 0 });
        Object.assign(scratch, { canvas: null, context: null });
      }
    },
    FilterFactory: class {
      addAlphaFilter = (map: ArrayLike<number>) => nameOf({ luminosity: false, map });
      addLuminosityFilter = (map: ArrayLike<number> | null) =>
        nameOf({ luminosity: true, map: map ?? null });
      addFilter = () => "none";
      addHCMFilter = () => "none";
      addHighlightHCMFilter = () => "none";
      destroy(): void {
        rules.clear();
      }
    },
  };
}
