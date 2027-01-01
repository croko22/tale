import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { textNodes } from "./document";
import { textHitAt } from "./page-turn";

const realGetClientRects = (Range.prototype as { getClientRects?: unknown }).getClientRects;

function rect(left: number, top: number, right: number, bottom: number) {
  return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top };
}

let target: { node: Text; offset: number; rect: ReturnType<typeof rect> } | undefined;

beforeEach(() => {
  target = undefined;
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value(this: Range) {
      if (target && this.startContainer === target.node && this.startOffset === target.offset)
        return [target.rect];
      return [];
    },
  });
});

afterEach(() => {
  if (realGetClientRects === undefined)
    delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
  else
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: realGetClientRects,
    });
});

function doc(html: string): Document {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return parsed;
}

describe("textHitAt", () => {
  it("hits a non-whitespace character and maps source offset across inline markup", () => {
    const page = doc("<p>One <em>two</em> three</p>");
    const nodes = textNodes(page);
    const em = nodes.find((node) => node.data === "two");
    if (!em) throw new Error("missing inline text");
    // "One " (4) precedes; 'w' is offset 1 inside "two".
    target = { node: em, offset: 1, rect: rect(10, 10, 20, 20) };
    const hit = textHitAt(page, 15, 15);
    expect(hit).toBeDefined();
    expect(hit?.node).toBe(em);
    expect(hit?.nodeOffset).toBe(1);
    expect(hit?.sourceOffset).toBe(5);
    expect(section(page)[hit?.sourceOffset ?? -1]).toBe("w");
  });

  it("does not count a caret snapped to nearby text: a point outside every character rect is no hit", () => {
    const page = doc("<p>One <em>two</em> three</p>");
    const em = textNodes(page).find((node) => node.data === "two");
    if (!em) throw new Error("missing inline text");
    target = { node: em, offset: 1, rect: rect(10, 10, 20, 20) };
    expect(textHitAt(page, 500, 500)).toBeUndefined();
    expect(textHitAt(page, 9, 15)).toBeUndefined();
    expect(textHitAt(page, 15, 9)).toBeUndefined();
  });

  it("rejects whitespace: blank areas and space characters are not text hits", () => {
    const page = doc("<p>One two</p>");
    const nodes = textNodes(page);
    const only = nodes[0];
    // The space between words has a rect, but it is whitespace.
    target = { node: only, offset: 3, rect: rect(10, 10, 20, 20) };
    expect(textHitAt(page, 15, 15)).toBeUndefined();
    // No character rect at all -> no hit.
    target = undefined;
    expect(textHitAt(page, 15, 15)).toBeUndefined();
  });

  it("ignores text inside style/script and counts source order from textNodes", () => {
    const page = doc("<body><style>p{color:red}</style><p>Real</p></body>");
    const nodes = textNodes(page);
    const real = nodes.find((node) => node.data === "Real");
    if (!real) throw new Error("missing text");
    target = { node: real, offset: 0, rect: rect(0, 0, 50, 50) };
    const hit = textHitAt(page, 5, 5);
    expect(hit?.sourceOffset).toBe(0);
  });
});

function section(page: Document): string {
  return textNodes(page)
    .map((node) => node.data)
    .join("");
}
