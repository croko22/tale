import { describe, expect, it } from "vitest";
import { sectionText } from "../epub/document";
import { DEFAULT_SAFETY_LIMIT, sectionChunks, splitChunks } from "./chunks";

function page(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function covered(text: string, spans: { start: number; end: number }[]): boolean {
  const map = new Array(text.length).fill(false);
  for (const span of spans)
    for (let index = span.start; index < span.end; index++) map[index] = true;
  return Array.from(text).every((character, index) => /\s/.test(character) || map[index]);
}

describe("playback chunking", () => {
  it("keeps abbreviations, decimals and closing punctuation inside one sentence", () => {
    const chunks = splitChunks('Mr. Smith paid 3.14 for tea. She said "Go now." He stayed.');
    expect(chunks.map((span) => span.text)).toEqual([
      "Mr. Smith paid 3.14 for tea.",
      'She said "Go now."',
      "He stayed.",
    ]);
  });

  it("keeps URLs, emails and dotted versions whole", () => {
    const chunks = splitChunks(
      "Visit https://example.com/a.b.c or mail a.b@example.com. Version 1.2.3 shipped.",
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0].text).toContain("https://example.com/a.b.c");
    expect(chunks[0].text).toContain("a.b@example.com");
    expect(chunks[1].text).toBe("Version 1.2.3 shipped.");
  });

  it("ends unfinished text at paragraph and heading boundaries", () => {
    const doc = page("<h1>A title</h1><p>No period here</p><p>Another line</p>");
    const chunks = sectionChunks(doc, "chapter.xhtml");
    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "A title",
      "No period here",
      "Another line",
    ]);
    expect(new Set(chunks.map((chunk) => chunk.section))).toEqual(new Set(["chapter.xhtml"]));
  });

  it("addresses the exact source text in reading order", () => {
    const doc = page("<p>Hello <em>world</em>. Next.</p><p>Last line</p>");
    const text = sectionText(doc);
    const chunks = sectionChunks(doc, "chapter.xhtml");
    let previous = -1;
    for (const chunk of chunks) {
      expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
      expect(chunk.start).toBeGreaterThanOrEqual(previous);
      previous = chunk.end;
    }
    expect(covered(text, chunks)).toBe(true);
  });

  it("keeps sentences below the provisional ceiling intact", () => {
    const sentence = "A".repeat(DEFAULT_SAFETY_LIMIT - 1) + ".";
    expect(splitChunks(sentence)).toHaveLength(1);
  });

  it("splits an oversized sentence at a clause boundary without losing text", () => {
    const text =
      "Alpha beta gamma, delta epsilon zeta, eta theta iota, kappa lambda mu, nu xi omicron.";
    const chunks = splitChunks(text, { limit: 30 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((span) => span.end - span.start <= 30)).toBe(true);
    expect(chunks.map((span) => text.slice(span.start, span.end)).join(" ")).toBe(text);
  });

  it("falls back to a word boundary and never splits inside a word", () => {
    const text = "one two three four five six seven eight nine ten";
    const chunks = splitChunks(text, { limit: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((span) => span.end - span.start <= 20)).toBe(true);
    for (const span of chunks) {
      expect(text.slice(span.start, span.end).trim()).toBe(text.slice(span.start, span.end));
      expect(text.slice(span.start - 1, span.start)).toMatch(/\s|^$/);
    }
    expect(chunks.map((span) => text.slice(span.start, span.end)).join(" ")).toBe(text);
  });

  it("hard-splits a single unbroken token only beyond the ceiling", () => {
    const token = "x".repeat(100);
    const chunks = splitChunks(token, { limit: 40 });
    expect(chunks).toHaveLength(3);
    expect(chunks.every((span) => span.end - span.start <= 40)).toBe(true);
    expect(chunks.map((span) => token.slice(span.start, span.end)).join("")).toBe(token);
  });

  it("returns no chunks for empty or whitespace-only documents", () => {
    expect(splitChunks("")).toEqual([]);
    expect(splitChunks("   \n\t ")).toEqual([]);
    expect(sectionChunks(page("<p> </p>"), "empty.xhtml")).toEqual([]);
  });
});
