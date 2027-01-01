import { describe, expect, it } from "vitest";
import { comparePdfPoints, findSentenceAtPoint, type PdfSentenceRange } from "./text-runs";

const sentences: PdfSentenceRange[] = [
  {
    text: "First sentence.",
    start: 0,
    end: 15,
    from: { item: 0, offset: 0 },
    to: { item: 0, offset: 15 },
  },
  {
    text: "Multi-run sentence.",
    start: 16,
    end: 35,
    from: { item: 0, offset: 16 },
    to: { item: 2, offset: 8 },
  },
  {
    text: "Last.",
    start: 36,
    end: 41,
    from: { item: 2, offset: 10 },
    to: { item: 2, offset: 15 },
  },
];

describe("PDF sentence click mapping", () => {
  it("finds a sentence from any text run it spans", () => {
    expect(findSentenceAtPoint(sentences, { item: 0, offset: 0 })).toBe(0);
    expect(findSentenceAtPoint(sentences, { item: 0, offset: 16 })).toBe(1);
    expect(findSentenceAtPoint(sentences, { item: 1, offset: 4 })).toBe(1);
    expect(findSentenceAtPoint(sentences, { item: 2, offset: 8 })).toBe(1);
    expect(findSentenceAtPoint(sentences, { item: 2, offset: 10 })).toBe(2);
    expect(findSentenceAtPoint(sentences, { item: 2, offset: 15 })).toBe(2);
  });

  it("ignores whitespace and points outside every sentence", () => {
    expect(findSentenceAtPoint(sentences, { item: 2, offset: 9 })).toBe(-1);
    expect(findSentenceAtPoint(sentences, { item: 3, offset: 0 })).toBe(-1);
    expect(findSentenceAtPoint(sentences, { item: 0, offset: -1 })).toBe(-1);
    expect(findSentenceAtPoint([], { item: 0, offset: 0 })).toBe(-1);
  });
});

describe("PDF point ordering", () => {
  it("orders by text item first and offset second", () => {
    expect(comparePdfPoints({ item: 0, offset: 9 }, { item: 1, offset: 0 })).toBeLessThan(0);
    expect(comparePdfPoints({ item: 1, offset: 0 }, { item: 1, offset: 5 })).toBeLessThan(0);
    expect(comparePdfPoints({ item: 1, offset: 5 }, { item: 1, offset: 5 })).toBe(0);
    expect(comparePdfPoints({ item: 2, offset: 0 }, { item: 1, offset: 5 })).toBeGreaterThan(0);
  });
});
