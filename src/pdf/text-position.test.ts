import { describe, expect, it } from "vitest";
import { pdfPageSentences } from "./sentence-map";
import { decodePdfAnchor, encodePdfAnchor, resolvePdfAnchor } from "./text-position";

const hash = "a".repeat(64);
const total = 10;

type Run = { str: string; hasEOL: boolean };

function pageOf(page: number, items: Run[]) {
  return { page, sentences: pdfPageSentences(items) };
}

function raw(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    kind: "pdf-text",
    hash,
    page: 1,
    start: 0,
    end: 6,
    quote: "Hello.",
    ...overrides,
  });
}

describe("PDF text anchor roundtrip", () => {
  it("round-trips the exact sentence span and returns the actual matched sentence", () => {
    const items: Run[] = [
      { str: "Mr. Sm", hasEOL: false },
      { str: "ith paid", hasEOL: true },
      { str: "3.14 🙂.  Next.", hasEOL: false },
    ];
    const sentences = pdfPageSentences(items);
    const [first, next] = sentences;
    const locator = encodePdfAnchor(hash, 3, next);
    const anchor = decodePdfAnchor(locator, 3, hash, total);
    const resolved = resolvePdfAnchor(anchor, { page: 3, sentences });

    expect(anchor).toEqual({ hash, page: 3, start: next.start, end: next.end, quote: "Next." });
    expect(resolved).toBe(next);
    expect(resolved.from).toEqual(next.from);
    expect(resolved.to).toEqual(next.to);
    expect(first.start).not.toBe(next.start);
  });

  it("does not mutate the decoded anchor or the caller page", () => {
    const items: Run[] = [{ str: "Hello there.", hasEOL: false }];
    const page = pageOf(1, items);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, page.sentences[0]), 3, hash, total);
    const before = JSON.stringify({ anchor, page });

    resolvePdfAnchor(anchor, page);

    expect(JSON.stringify({ anchor, page })).toBe(before);
  });
});

describe("PDF text anchor offsets", () => {
  it("resolves duplicate sentence text only at the encoded offset", () => {
    const items: Run[] = [{ str: "Repeat. Repeat.", hasEOL: false }];
    const sentences = pdfPageSentences(items);
    expect(sentences.map((sentence) => sentence.text)).toEqual(["Repeat.", "Repeat."]);
    expect(sentences[1].start).toBeGreaterThan(sentences[0].start);

    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 2, sentences[1]), 3, hash, total);
    const resolved = resolvePdfAnchor(anchor, { page: 2, sentences });

    expect(resolved).toBe(sentences[1]);
    expect(resolved).not.toBe(sentences[0]);
    expect(resolved.start).toBe(sentences[1].start);
  });

  it("yields current item endpoints and a usable range after a fragmentation change", () => {
    const before: Run[] = [
      { str: "Mr. Sm", hasEOL: false },
      { str: "ith paid", hasEOL: true },
      { str: "3.14 🙂.  Next.", hasEOL: false },
    ];
    const after: Run[] = [
      { str: "Mr. Smith paid 3.14 🙂.", hasEOL: true },
      { str: " Next.", hasEOL: false },
    ];
    const beforeSentences = pdfPageSentences(before);
    const afterSentences = pdfPageSentences(after);
    expect(afterSentences.map((sentence) => sentence.text)).toEqual(
      beforeSentences.map((sentence) => sentence.text),
    );

    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, beforeSentences[1]), 3, hash, total);
    const resolved = resolvePdfAnchor(anchor, { page: 1, sentences: afterSentences });

    expect(resolved).toBe(afterSentences[1]);
    expect(resolved.from).toEqual(afterSentences[1].from);
    expect(resolved.to).toEqual(afterSentences[1].to);
    expect(resolved.from).not.toEqual(beforeSentences[1].from);
    expect(resolved.to).not.toEqual(beforeSentences[1].to);

    const { from, to } = resolved;
    expect(from.item).toBe(to.item);
    expect(after[from.item].str.slice(from.offset, to.offset)).toBe(resolved.text);
  });
});

describe("PDF text anchor bounded quote", () => {
  it("stores only a bounded quote for a long sentence and restores the full span", () => {
    const text = `${"word ".repeat(300).trimEnd()}.`;
    const items: Run[] = [{ str: text, hasEOL: false }];
    const sentences = pdfPageSentences(items);
    const [sentence] = sentences;
    const locator = encodePdfAnchor(hash, 1, sentence);

    expect((JSON.parse(locator) as { quote: string }).quote).toHaveLength(64);
    expect(locator).not.toContain(text);
    expect(locator.length).toBeLessThan(400);

    const anchor = decodePdfAnchor(locator, 3, hash, total);
    expect(resolvePdfAnchor(anchor, { page: 1, sentences })).toBe(sentence);
  });

  it("round-trips a bounded quote cut at a UTF-16 surrogate boundary", () => {
    const text = `${"a".repeat(63)}🙂 tail.`;
    const items: Run[] = [{ str: text, hasEOL: false }];
    const sentences = pdfPageSentences(items);
    const [sentence] = sentences;
    const locator = encodePdfAnchor(hash, 1, sentence);

    expect((JSON.parse(locator) as { quote: string }).quote).toHaveLength(64);

    const anchor = decodePdfAnchor(locator, 3, hash, total);
    expect(resolvePdfAnchor(anchor, { page: 1, sentences })).toBe(sentence);
  });

  it("requires the canonical quote length min(64, end - start) at decode", () => {
    // end - start = 6, so the canonical quote length is 6, not 5 or 7.
    expect(() => decodePdfAnchor(raw({ quote: "Hello" }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ quote: "Hello.." }), 3, hash, total)).toThrow();
    expect(decodePdfAnchor(raw({ quote: "Hello." }), 3, hash, total).quote).toBe("Hello.");

    // A long span must carry the full bounded prefix of 64 code units.
    expect(
      decodePdfAnchor(raw({ end: 200, quote: "x".repeat(64) }), 3, hash, total).quote,
    ).toHaveLength(64);
    expect(() =>
      decodePdfAnchor(raw({ end: 200, quote: "x".repeat(63) }), 3, hash, total),
    ).toThrow();
  });
});

describe("PDF text anchor rejection", () => {
  it("requires a lowercase 64-character hex BLAKE3 hash at encode and decode", () => {
    const items: Run[] = [{ str: "Hello.", hasEOL: false }];
    const sentence = pdfPageSentences(items)[0];
    const locator = encodePdfAnchor(hash, 1, sentence);

    expect(() => encodePdfAnchor("A".repeat(64), 1, sentence)).toThrow();
    expect(() => encodePdfAnchor("g".repeat(64), 1, sentence)).toThrow();
    expect(() => encodePdfAnchor("a".repeat(63), 1, sentence)).toThrow();
    expect(() => encodePdfAnchor("a".repeat(65), 1, sentence)).toThrow();
    expect(() => decodePdfAnchor(locator, 3, "A".repeat(64), total)).toThrow();
    expect(() => decodePdfAnchor(locator, 3, "a".repeat(63), total)).toThrow();
  });

  it("rejects an unknown locator version", () => {
    const items: Run[] = [{ str: "Hello.", hasEOL: false }];
    const locator = encodePdfAnchor(hash, 1, pdfPageSentences(items)[0]);

    expect(() => decodePdfAnchor(locator, 2, hash, total)).toThrow();
    expect(() => decodePdfAnchor(locator, 4, hash, total)).toThrow();
  });

  it("rejects a locator bound to a different source hash", () => {
    const items: Run[] = [{ str: "Hello.", hasEOL: false }];
    const locator = encodePdfAnchor(hash, 1, pdfPageSentences(items)[0]);

    expect(() => decodePdfAnchor(locator, 3, "b".repeat(64), total)).toThrow();
  });

  it("rejects a page outside the known page count", () => {
    const items: Run[] = [{ str: "Hello.", hasEOL: false }];
    const sentence = pdfPageSentences(items)[0];

    expect(() => decodePdfAnchor(encodePdfAnchor(hash, 4, sentence), 3, hash, 3)).toThrow();
    expect(() => decodePdfAnchor(encodePdfAnchor(hash, 0, sentence), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(encodePdfAnchor(hash, 1, sentence), 3, hash, 0)).toThrow();
  });

  it("rejects an invalid span range", () => {
    expect(() => decodePdfAnchor(raw({ start: 6, end: 6 }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ start: -1 }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ start: 0.5 }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ end: 2 ** 53 }), 3, hash, total)).toThrow();
  });

  it("rejects malformed or non-text locators", () => {
    expect(() => decodePdfAnchor(null, 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor("not json", 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor("42", 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ kind: "epub-text" }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ quote: "" }), 3, hash, total)).toThrow();
    expect(() => decodePdfAnchor(raw({ quote: "x".repeat(65) }), 3, hash, total)).toThrow();
  });

  it("rejects a changed page instead of nearest-matching a sentence", () => {
    const [sentence] = pdfPageSentences([{ str: "Original.", hasEOL: false }]);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, sentence), 3, hash, total);
    const changed = pageOf(1, [{ str: "Original! Edited.", hasEOL: false }]);

    expect(() => resolvePdfAnchor(anchor, changed)).toThrow();
  });

  it("does not fall back to the first sentence when the encoded offset disappears", () => {
    const original = pdfPageSentences([{ str: "Repeat. Repeat.", hasEOL: false }]);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, original[1]), 3, hash, total);
    const shorter = pageOf(1, [{ str: "Repeat.", hasEOL: false }]);

    expect(() => resolvePdfAnchor(anchor, shorter)).toThrow();
  });

  it("rejects a span whose bounded quote no longer matches", () => {
    const [sentence] = pdfPageSentences([{ str: "Hello there.", hasEOL: false }]);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, sentence), 3, hash, total);
    const tampered = { ...anchor, quote: "Hello" };

    expect(() =>
      resolvePdfAnchor(tampered, pageOf(1, [{ str: "Hello there.", hasEOL: false }])),
    ).toThrow();
  });

  it("rejects resolving against a different page", () => {
    const [sentence] = pdfPageSentences([{ str: "Hello.", hasEOL: false }]);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, sentence), 3, hash, total);

    expect(() => resolvePdfAnchor(anchor, pageOf(2, [{ str: "Hello.", hasEOL: false }]))).toThrow();
  });

  it("rejects an ambiguous page with duplicate identical spans", () => {
    const [sentence] = pdfPageSentences([{ str: "Repeat.", hasEOL: false }]);
    const anchor = decodePdfAnchor(encodePdfAnchor(hash, 1, sentence), 3, hash, total);
    const duplicated = { page: 1, sentences: [sentence, sentence] };

    expect(() => resolvePdfAnchor(anchor, duplicated)).toThrow(/ambiguous/i);
  });
});

describe("PDF text anchors saved before block boundaries", () => {
  const geometry = (str: string, y: number) => ({
    str,
    hasEOL: true,
    transform: [10, 0, 0, 10, 72, y],
    width: str.length * 5,
  });
  const items = [
    geometry("Goals", 700),
    geometry("• Ship the reader", 688),
    geometry("• Fix it", 676),
  ];
  const [old] = pdfPageSentences(items.map(({ str, hasEOL }) => ({ str, hasEOL })));
  const anchor = () => decodePdfAnchor(encodePdfAnchor(hash, 1, old), 3, hash, total);

  it("selects the passage at the start of an old merged sentence", () => {
    expect(resolvePdfAnchor(anchor(), pageOf(1, items)).text).toBe("Goals");
  });

  it("still rejects when the text at that start differs", () => {
    const other = [geometry("Gates", 700), ...items.slice(1)];
    expect(() => resolvePdfAnchor(anchor(), pageOf(1, other))).toThrow();
  });
});
