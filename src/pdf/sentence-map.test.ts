import { describe, expect, it } from "vitest";
import { pdfPageSentences } from "./sentence-map";

describe("PDF page sentence addresses", () => {
  it("maps a complete sentence across text runs and line wraps without splitting words or decimals", () => {
    const items = [
      { str: "Mr. Sm", hasEOL: false },
      { str: "ith paid", hasEOL: true },
      { str: "3.14 🙂.  Next.", hasEOL: false },
    ];
    const [first, next] = pdfPageSentences(items);
    expect(first).toEqual({
      text: "Mr. Smith paid 3.14 🙂.",
      start: 0,
      end: 23,
      from: { item: 0, offset: 0 },
      to: { item: 2, offset: 8 },
    });
    expect(next).toEqual({
      text: "Next.",
      start: 25,
      end: 30,
      from: { item: 2, offset: 10 },
      to: { item: 2, offset: 15 },
    });
  });

  it("keeps full selection ranges independent of narration chunk size and skips empty runs", () => {
    const text = `${"word ".repeat(300).trimEnd()}.`;
    const items = [
      { str: "", hasEOL: true },
      { str: text, hasEOL: false },
      { str: "", hasEOL: true },
    ];
    expect(pdfPageSentences(items)).toEqual([
      {
        text,
        start: 1,
        end: 1 + text.length,
        from: { item: 1, offset: 0 },
        to: { item: 1, offset: text.length },
      },
    ]);
    expect(pdfPageSentences([])).toEqual([]);
  });
});
