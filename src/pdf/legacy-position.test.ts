import { describe, expect, it } from "vitest";
import type { ReaderChapter } from "../reader";
import {
  type LegacyPdfProgress,
  type LegacyPdfUnresolvedReason,
  type PdfPageRun,
  resolveLegacyPdfPosition,
} from "./legacy-position";

function progress(
  locator: string | null,
  sentenceIndex: number | null,
  locatorVersion = 1,
): LegacyPdfProgress {
  return { locator, locatorVersion, sentenceIndex };
}

function chapters(...specs: [title: string, sentences: string[]][]): ReaderChapter[] {
  return specs.map(([title, sentences]) => ({ title, sentences }));
}

function pageLoader(pages: Record<number, readonly PdfPageRun[]>) {
  const calls: number[] = [];
  return {
    calls,
    load: async (page: number): Promise<readonly PdfPageRun[]> => {
      calls.push(page);
      const items = pages[page];
      if (!items) throw new Error(`page ${page} could not be loaded`);
      return items;
    },
  };
}

const unresolved = (reason: LegacyPdfUnresolvedReason) => ({ status: "unresolved", reason });

describe("legacy PDF position resolution", () => {
  it("resolves the whole sentence on the physical page named by the chapter title", async () => {
    const legacy = chapters(["Page 1", ["Intro."]], ["Page 3", ["Alpha beta.", "Gamma came."]]);
    const loader = pageLoader({
      3: [
        { str: "Alpha beta.", hasEOL: true },
        { str: "Gamma came.", hasEOL: false },
      ],
    });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:1", 2), legacy, 4, loader.load),
    ).resolves.toEqual({
      status: "sentence",
      page: 3,
      text: "Gamma came.",
      start: 12,
      end: 23,
      from: { item: 1, offset: 0 },
      to: { item: 1, offset: 11 },
    });
    expect(loader.calls).toEqual([3]);
  });

  it("derives the page from the title across a compressed chapter list, never from the chapter index", async () => {
    const legacy = chapters(["Page 2", ["First page text."]], ["Page 5", ["Second page text."]]);
    const loader = pageLoader({ 5: [{ str: "Second page text.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:1", 1), legacy, 6, loader.load),
    ).resolves.toEqual({
      status: "sentence",
      page: 5,
      text: "Second page text.",
      start: 0,
      end: 17,
      from: { item: 0, offset: 0 },
      to: { item: 0, offset: 17 },
    });
    expect(loader.calls).toEqual([5]);
  });

  it("matches an exact whole sentence by text rather than by its position on the page", async () => {
    const legacy = chapters(["Page 1", ["Unique line."]]);
    const loader = pageLoader({
      1: [
        { str: "Wrong first.", hasEOL: true },
        { str: "Unique line.", hasEOL: false },
      ],
    });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, loader.load),
    ).resolves.toEqual({
      status: "sentence",
      page: 1,
      text: "Unique line.",
      start: 13,
      end: 25,
      from: { item: 1, offset: 0 },
      to: { item: 1, offset: 12 },
    });
  });

  it("returns only page resolution when the sentence occurs twice on that page", async () => {
    const legacy = chapters(["Page 1", ["Repeat me."]]);
    const loader = pageLoader({ 1: [{ str: "Repeat me. Repeat me.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, loader.load),
    ).resolves.toEqual({ status: "page", page: 1 });
  });

  it("returns only page resolution when the saved text occurs twice in the legacy chapter", async () => {
    const legacy = chapters(["Page 1", ["Other.", "Repeat me.", "Repeat me."]]);
    const loader = pageLoader({ 1: [{ str: "Repeat me.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 2), legacy, 1, loader.load),
    ).resolves.toEqual({ status: "page", page: 1 });
    expect(loader.calls).toEqual([1]);
  });

  it("returns only page resolution when the page has no exact whole-sentence match", async () => {
    const legacy = chapters(["Page 1", ["Unique line."]]);
    const loader = pageLoader({ 1: [{ str: "Unique line items.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, loader.load),
    ).resolves.toEqual({ status: "page", page: 1 });
  });

  it("rejects a chapter and sentence index that disagree without loading the page", async () => {
    const legacy = chapters(["Page 1", ["A.", "B."]], ["Page 2", ["C."]]);
    const loader = pageLoader({ 1: [{ str: "C.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 2), legacy, 2, loader.load),
    ).resolves.toEqual(unresolved("index-mismatch"));
    expect(loader.calls).toEqual([]);
  });

  it.each([-1, 3, 1.5])("rejects the out-of-range or non-integer index %s", async (index) => {
    const legacy = chapters(["Page 1", ["A.", "B."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", index), legacy, 1, loader.load),
    ).resolves.toEqual(unresolved("index-mismatch"));
    expect(loader.calls).toEqual([]);
  });

  it("rejects a chapter index outside the extracted chapters without loading the page", async () => {
    const legacy = chapters(["Page 1", ["A."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:4", 0), legacy, 1, loader.load),
    ).resolves.toEqual(unresolved("index-mismatch"));
    expect(loader.calls).toEqual([]);
  });

  it("treats a missing row or field as unresolved instead of assuming the first page", async () => {
    const legacy = chapters(["Page 1", ["A."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });
    const rows = [null, progress(null, 0), progress("chapter:0", null)];

    for (const row of rows) {
      await expect(resolveLegacyPdfPosition(row, legacy, 1, loader.load)).resolves.toEqual(
        unresolved("missing-progress"),
      );
    }
    expect(loader.calls).toEqual([]);
  });

  it.each([0, 2, 3])("rejects the unsupported locator version %s", async (version) => {
    const legacy = chapters(["Page 1", ["A."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0, version), legacy, 1, loader.load),
    ).resolves.toEqual(unresolved("unsupported-version"));
    expect(loader.calls).toEqual([]);
  });

  it.each([
    "chapter:",
    "chapter:x",
    "chapter:-1",
    "chapter:1.5",
    "chapter: 1",
    "chapter:1x",
    "page:1",
  ])("rejects the invalid locator %s", async (locator) => {
    const legacy = chapters(["Page 1", ["A."]], ["Page 2", ["B."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress(locator, 0), legacy, 2, loader.load),
    ).resolves.toEqual(unresolved("invalid-locator"));
    expect(loader.calls).toEqual([]);
  });

  it("rejects a chapter title that is not a physical page name", async () => {
    const legacy = chapters(["Introduction", ["A."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, loader.load),
    ).resolves.toEqual(unresolved("invalid-locator"));
    expect(loader.calls).toEqual([]);
  });

  it("rejects a page name outside the document instead of clamping it", async () => {
    const legacy = chapters(["Page 9", ["A."]]);
    const loader = pageLoader({ 8: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 8, loader.load),
    ).resolves.toEqual(unresolved("page-out-of-range"));
    expect(loader.calls).toEqual([]);
  });

  it("rejects an invalid page count instead of clamping the page", async () => {
    const legacy = chapters(["Page 1", ["A."]]);
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 0, loader.load),
    ).resolves.toEqual(unresolved("page-out-of-range"));
    expect(loader.calls).toEqual([]);
  });

  it("returns unresolved when the target page fails to load", async () => {
    const legacy = chapters(["Page 2", ["A."]]);
    const loader = {
      calls: 0,
      load: async (): Promise<readonly PdfPageRun[]> => {
        loader.calls += 1;
        throw new Error("document closed");
      },
    };

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 2, loader.load),
    ).resolves.toEqual(unresolved("load-failed"));
    expect(loader.calls).toBe(1);
  });

  it("returns unresolved when the loader returns data outside its contract", async () => {
    const legacy = chapters(["Page 1", ["A."]]);
    const loader = pageLoader({});
    const malformed = (async () => null) as unknown as (page: number) => Promise<PdfPageRun[]>;

    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, malformed),
    ).resolves.toEqual(unresolved("load-failed"));
    await expect(
      resolveLegacyPdfPosition(progress("chapter:0", 0), legacy, 1, loader.load),
    ).resolves.toEqual(unresolved("load-failed"));
  });

  it("does not mutate the supplied progress or chapters", async () => {
    const saved = progress("chapter:0", 0);
    const legacy = chapters(["Page 1", ["A."]]);
    const before = JSON.stringify({ saved, legacy });
    const loader = pageLoader({ 1: [{ str: "A.", hasEOL: false }] });

    await resolveLegacyPdfPosition(saved, legacy, 1, loader.load);

    expect(JSON.stringify({ saved, legacy })).toBe(before);
  });
});

describe("legacy PDF positions on pages split into blocks", () => {
  it("selects the passage at the start of a sentence that is now several blocks", async () => {
    const items = ["Goals", "• Ship the reader"].map((str, index) => ({
      str,
      hasEOL: true,
      transform: [10, 0, 0, 10, 72, 700 - index * 12],
      width: str.length * 5,
    }));
    const resolution = await resolveLegacyPdfPosition(
      { locator: "chapter:0", locatorVersion: 1, sentenceIndex: 0 },
      [{ title: "Page 1", sentences: ["Goals • Ship the reader"] }],
      1,
      async () => items,
    );
    expect(resolution).toMatchObject({ status: "sentence", page: 1, text: "Goals", start: 0 });
  });
});
