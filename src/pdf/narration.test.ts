import { describe, expect, it, vi } from "vitest";
import { collectPdfNarration, pdfChunkAt, pdfPageChunks, sentenceOfChunk } from "./narration";
import { pdfPageSentences } from "./sentence-map";
import { decodePdfAnchor, PDF_ANCHOR_VERSION, resolvePdfAnchor } from "./text-position";

const hash = "0123456789abcdef".repeat(4);
const run = (str: string, hasEOL = false) => ({ str, hasEOL });
const collect = (pages: { str: string; hasEOL: boolean }[][]) =>
  collectPdfNarration({
    hash,
    pageCount: pages.length,
    pageRuns: async (page) => pages[page - 1],
    cancelled: () => false,
  });

describe("PDF narration text", () => {
  it("continues across pages in order and skips pages without text", async () => {
    const text = await collect([
      [run("One. Two", true), run("goes on.")],
      [],
      [run("  ")],
      [run("Three.")],
    ]);
    expect(text?.chunks.map(({ section, text: spoken }) => [section, spoken])).toEqual([
      ["1", "One."],
      ["1", "Two goes on."],
      ["4", "Three."],
    ]);
  });

  it("gives each chunk a checkpoint that restores its exact sentence", async () => {
    const pages = [[run("One. Two", true), run("goes on.")]];
    const text = await collect(pages);
    const locator = text?.chunks[1].locator ?? "";
    const anchor = decodePdfAnchor(locator, PDF_ANCHOR_VERSION, hash, 1);
    const sentence = resolvePdfAnchor(anchor, { page: 1, sentences: pdfPageSentences(pages[0]) });
    expect(sentence.text).toBe("Two goes on.");
  });

  it("splits an oversized sentence while keeping its one checkpoint and highlight", () => {
    const sentences = pdfPageSentences([run(`${"word, ".repeat(500)}end.`)]);
    const chunks = pdfPageChunks(hash, 1, sentences);
    expect(chunks.length).toBeGreaterThan(1);
    expect(new Set(chunks.map((chunk) => chunk.locator)).size).toBe(1);
    for (const chunk of chunks) {
      expect(chunk.end - chunk.start).toBe(chunk.text.length);
      expect(sentenceOfChunk(new Map([[1, sentences]]), chunk)).toBe(sentences[0]);
    }
  });

  it("never passes NUL characters to speech and keeps source offsets", async () => {
    const text = await collect([[run("A\0b.")], [run("\0")]]);
    expect(text?.chunks).toHaveLength(1);
    expect(text?.chunks[0]).toMatchObject({ text: "A b.", start: 0, end: 4 });
  });

  it("skips a page that cannot be read", async () => {
    const text = await collectPdfNarration({
      hash,
      pageCount: 2,
      pageRuns: async (page) => {
        if (page === 1) throw new Error("damaged");
        return [run("Two.")];
      },
      cancelled: () => false,
    });
    expect(text?.chunks.map((chunk) => chunk.text)).toEqual(["Two."]);
  });

  it("stops reading pages once cancelled", async () => {
    const pageRuns = vi.fn(async () => [run("One.")]);
    let read = 0;
    const text = await collectPdfNarration({
      hash,
      pageCount: 50,
      pageRuns,
      cancelled: () => read >= 2,
      onPage: () => {
        read += 1;
      },
    });
    expect(text).toBeUndefined();
    expect(pageRuns).toHaveBeenCalledTimes(2);
  });

  it("finds the chunk at a position, else the next readable one, else the last", async () => {
    const chunks = (await collect([[run("One. Two.")], [], [run("Three.")]]))?.chunks ?? [];
    expect(pdfChunkAt(chunks, 1, 0)).toBe(0);
    expect(pdfChunkAt(chunks, 1, 5)).toBe(1);
    expect(pdfChunkAt(chunks, 2, 0)).toBe(2);
    expect(pdfChunkAt(chunks, 9, 0)).toBe(2);
    expect(pdfChunkAt([], 1, 0)).toBe(0);
  });
});
