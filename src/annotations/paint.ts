import type { Annotation } from "../bindings";
import { COLORS, locate, type PlacedText, rangeOf, type Span } from "./passage";

/** Highlight names, as used by `::highlight()` in the stylesheets. */
const NOTE = "tale-note";
const TARGET = "tale-target";
const NAMES = [...COLORS.map((color) => `tale-${color}`), NOTE, TARGET];

/**
 * Paints saved highlights with the CSS Custom Highlight API, which draws over the
 * text without adding elements: pagination, source offsets, and the spoken and
 * selected marks stay as they are. Call it again after anything splits or joins
 * text nodes, because the painted ranges belong to the old ones.
 *
 * `target` is the passage an open menu or note acts on.
 */
export function paintAnnotations(
  view: (Window & typeof globalThis) | null,
  texts: readonly PlacedText[],
  text: string,
  annotations: readonly Annotation[],
  target?: Span,
): void {
  const registry = view?.CSS?.highlights;
  if (!view || !registry || typeof view.Highlight === "undefined") return;
  const ranges = new Map<string, Range[]>(NAMES.map((name) => [name, []]));
  const add = (name: string, span: Span) => {
    const range = rangeOf(span, texts);
    if (range) ranges.get(name)?.push(range);
  };
  for (const annotation of annotations) {
    const span = locate(annotation, text);
    if (!span) continue;
    add(`tale-${annotation.color}`, span);
    if (annotation.note) add(NOTE, span);
  }
  if (target) add(TARGET, target);
  for (const [name, found] of ranges) {
    if (found.length) registry.set(name, new view.Highlight(...found));
    else registry.delete(name);
  }
}
