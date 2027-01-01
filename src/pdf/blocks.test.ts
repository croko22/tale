import { describe, expect, it } from "vitest";
import { pdfPageChunks } from "./narration";
import { pdfPageSentences } from "./sentence-map";

type Run = { str: string; hasEOL: boolean; transform?: number[]; width?: number };

/** One line of 10pt monospace-like text, 5 points per character. */
const line = (str: string, y: number, x = 72, size = 10): Run => ({
  str,
  hasEOL: true,
  transform: [size, 0, 0, size, x, y],
  width: str.length * size * 0.5,
});
const texts = (items: Run[]) => pdfPageSentences(items).map(({ text }) => text);
const bare = (items: Run[]) => items.map(({ str, hasEOL }) => ({ str, hasEOL }));
const full = (str: string) => str.padEnd(80, "m");

const slide = [
  line("Chapter 3", 760, 72, 18),
  line("Goals", 730),
  line("• Ship the reader", 718),
  line("• Fix the voice", 706),
  line("• Keep it small", 694),
  line("Summary of the plan", 682),
  line(full("This paragraph starts here and it wraps over the full column "), 658),
  line("before it ends.", 646),
];

describe("PDF page block boundaries", () => {
  it("splits headings, list items and paragraphs", () => {
    expect(texts(slide)).toEqual([
      "Chapter 3",
      "Goals",
      "• Ship the reader",
      "• Fix the voice",
      "• Keep it small",
      "Summary of the plan",
      `${slide[6].str} before it ends.`,
    ]);
  });

  it("keeps page offsets and run addresses", () => {
    const [merged] = pdfPageSentences(bare(slide));
    const sentences = pdfPageSentences(slide);
    for (const sentence of sentences) {
      expect(merged.text.slice(sentence.start, sentence.end)).toBe(sentence.text);
      expect(slide[sentence.from.item].str.slice(sentence.from.offset)).toContain(
        sentence.text.slice(0, 5),
      );
    }
    expect(sentences[2].from).toEqual({ item: 2, offset: 0 });
    expect(sentences[2].to).toEqual({ item: 2, offset: slide[2].str.length });
    expect(pdfPageChunks("a".repeat(64), 1, sentences).map((c) => c.text)).toEqual(texts(slide));
  });

  it("splits weak markers only after a finished or short line", () => {
    expect(texts([line("Steps to follow:", 700), line("1) open the book", 688)])).toEqual([
      "Steps to follow:",
      "1) open the book",
    ]);
    const prose = [line(full("The values were measured in table "), 700), line("4) and 5", 688)];
    expect(texts(prose)).toEqual([`${prose[0].str} 4) and 5`]);
  });

  it("splits at a wide vertical gap", () => {
    const items = [
      line(full("First line of a block "), 700),
      line(full("Second line of a block "), 688),
      line(full("Third line of a block "), 676),
      line(full("Fourth line of a block "), 664),
      line(full("Another block "), 634),
    ];
    expect(texts(items)).toHaveLength(2);
    expect(texts(items)[1]).toBe(items[4].str);
  });

  it("keeps wrapped prose with abbreviations and decimals together", () => {
    const items = [
      line(full("Yesterday the committee heard from our neighbour Mr. "), 700),
      line(full("Smith, who said the price rose by exactly "), 688),
      line("3.14 percent in the valley of", 676),
      line("Internationalization and then stopped.", 664),
      line(full("The next one mentions the honourable Mr."), 652),
      line("Jones.", 640),
    ];
    items[2].width = 380;
    expect(texts(items)).toEqual([
      `${items[0].str} ${items[1].str} 3.14 percent in the valley of Internationalization and then stopped.`,
      `${items[4].str} Jones.`,
    ]);
  });

  it("keeps a hyphenated wrap and a lowercase continuation together", () => {
    const hyphen = [line("A very exam-", 700), line("Ple of it", 688), line(full("x "), 676)];
    expect(texts(hyphen)[0].startsWith("A very exam- Ple of it")).toBe(true);
    const lower = [line("A short line", 700), line("goes on", 650), line("and on.", 638)];
    expect(texts(lower)).toEqual(["A short line goes on and on."]);
  });

  it("keeps a sentence that crosses two columns together", () => {
    const left = [700, 688, 676].map((y) => line("The left column text runs on to the", y));
    const right = [700, 688, 676].map((y) => line("Right column and keeps running on the", y, 320));
    expect(texts([...left, ...right])).toHaveLength(1);
  });

  it("does not split at a superscript or a large initial", () => {
    expect(texts([line(full("Water is "), 700), line("Another", 704, 500, 6)])).toHaveLength(1);
    expect(texts([line("O", 700, 72, 30), line("nce upon a time.", 676)])).toHaveLength(1);
  });

  it("gives each contents entry its own chunk", () => {
    const entry = (title: string, page: string, y: number): Run[] => [
      { ...line(title, y), hasEOL: false },
      line(page, y, 500),
    ];
    const gaps = [
      ...entry("The first chapter", "3", 700),
      ...entry("The second chapter", "17", 688),
    ];
    expect(texts(gaps)).toEqual(["The first chapter3", "The second chapter17"]);
    const leaders = [line("Preface ........ iv", 700), line("Method . . . . . . 12", 688)];
    expect(texts(leaders)).toEqual(["Preface ........ iv", "Method . . . . . . 12"]);
  });

  it("behaves as before for runs without geometry or with rotated text", () => {
    expect(texts(bare(slide))).toHaveLength(1);
    const rotated = slide.map((run) => ({ ...run, transform: [0, 10, -10, 0, 72, 700] }));
    expect(texts(rotated)).toEqual(texts(bare(slide)));
  });
});
