/**
 * Finds where headings, list items, paragraphs and contents entries begin on a
 * PDF page, from the geometry PDF.js reports for each text item.
 */

import { isAbbreviation } from "../audio/chunks";

/** The parts of a PDF.js text item that describe its text and place. */
export type PdfTextRun = {
  str: string;
  hasEOL: boolean;
  /** PDF text matrix `[a, b, c, d, x, y]` in page space, where y grows upwards. */
  transform?: readonly number[];
  width?: number;
};

type Line = {
  start: number;
  text: string;
  x: number;
  end: number;
  y: number;
  size: number;
  /** A contents entry: leader dots or a wide gap before a page number. */
  entry: boolean;
  /** Right edge of the column the line starts in. */
  edge: number;
  left: number;
};

const BULLET = /^[•‣▪▫◦●○■□➢❖]/;
const WEAK_MARKER = /^(?:[-–*·]|\d{1,3}[.)]|[a-zA-Z][.)]|\(\w{1,3}\))\s/;
const LEADERS = /(?:(?:\.\s?){4,}|…)\s*(?:\d+|[ivxlc]+)$/;
const PAGE_NUMBER = /^(?:\d+|[ivxlc]+)$/;

/** One line's geometry, or null when it has no upright, measurable text. */
function lineOf(start: number, runs: readonly PdfTextRun[]): Line | null {
  const text = runs
    .map((run) => run.str)
    .join("")
    .trim();
  const inked = runs.filter((run) => run.str.trim());
  let main: { length: number; y: number; size: number } | undefined;
  let x = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  let entry = LEADERS.test(text);
  for (const [index, { str, transform, width }] of inked.entries()) {
    if (!transform || width === undefined) return null;
    const [a, b, , d, left, y] = transform;
    if (!(a > 0 && d > 0 && Math.abs(b) < a / 10)) return null;
    if (index === inked.length - 1 && PAGE_NUMBER.test(str.trim()) && left - end > 3 * d) {
      entry = true;
    }
    x = Math.min(x, left);
    end = Math.max(end, left + width);
    if (!main || str.length > main.length) main = { length: str.length, y, size: d };
  }
  if (!main) return null;
  return { start, text, x, end, y: main.y, size: main.size, entry, edge: end, left: x };
}

/**
 * Sets each line's column edge from the lines sharing its left margin. In a
 * long column the widest tenth is ignored, so a title spanning two columns does
 * not make every line under it look short.
 */
function measureColumns(lines: readonly Line[]): void {
  const sorted = [...lines].sort((a, b) => a.x - b.x);
  let from = 0;
  for (let index = 1; index <= sorted.length; index += 1) {
    if (index < sorted.length && sorted[index].x - sorted[index - 1].x <= 2 * sorted[index].size) {
      continue;
    }
    const column = sorted.slice(from, index);
    const ends = column.map((line) => line.end).sort((a, b) => b - a);
    for (const line of column) {
      line.edge = ends[Math.floor(ends.length / 10)];
      line.left = column[0].x;
    }
    from = index;
  }
}

/** Vertical distance to the line below, in font sizes. */
const leading = (above: Line, below: Line) => (above.y - below.y) / below.size;

const sameSize = (a: Line, b: Line) => Math.abs(a.size - b.size) <= 0.15 * Math.max(a.size, b.size);

/** The page's ordinary line spacing, or undefined when it shows too little. */
function usualLeading(lines: readonly (Line | null)[]): number | undefined {
  const found: number[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const above = lines[index - 1];
    const below = lines[index];
    if (!above || !below || !sameSize(above, below)) continue;
    const gap = leading(above, below);
    if (gap > 0.5 && gap < 4) found.push(gap);
  }
  if (found.length < 3) return undefined;
  return found.sort((a, b) => a - b)[Math.floor(found.length / 2)];
}

/**
 * Whether `below` starts a new block. A missed boundary only makes a long
 * chunk, but a false one cuts a sentence, so weak evidence does not split.
 *
 * Strong: a bullet glyph, or the line above being a contents entry. Otherwise
 * the line must sit below the previous one (so column wraps and superscripts
 * never split), not continue it (hyphen, abbreviation, lowercase start), and
 * show a font size change, a gap wider than usual, or a line above that ended
 * although the next word would still have fitted. A number or dash marker also
 * splits after a finished or short line. Indents and font names are not used.
 */
function startsBlock(above: Line, below: Line, usual: number | undefined): boolean {
  if (above.entry || BULLET.test(below.text)) return true;
  if (leading(above, below) <= 0.5 || /\p{L}-$/u.test(above.text)) return false;

  const word = below.text.split(/\s/, 1)[0];
  const wordWidth = ((below.end - below.x) * word.length) / below.text.length;
  const room = above.edge - above.end;
  const short =
    room > Math.max(wordWidth + above.size, 0.2 * (above.edge - above.left)) &&
    !/,$/.test(above.text) &&
    !isAbbreviation(above.text);

  if (WEAK_MARKER.test(below.text)) return short || /[.!?:;]$/.test(above.text);
  if (/^\p{Ll}/u.test(below.text)) return false;
  // A large initial is one letter, not a heading.
  if (!sameSize(above, below)) return above.text.length > 1 && below.text.length > 1;
  return short || leading(above, below) > (usual ? Math.max(1.5, usual * 1.4) : 2.5);
}

/**
 * Splits one page into blocks, as offsets into the page text built by joining
 * the items with one space per line break. Runs without geometry give one block.
 * A contents entry is flagged so its leader dots are not read as sentences.
 */
export function pdfBlocks(items: readonly PdfTextRun[]): { start: number; entry: boolean }[] {
  const lines: (Line | null)[] = [];
  let runs: PdfTextRun[] = [];
  let start = 0;
  let length = 0;
  for (const [index, run] of items.entries()) {
    runs.push(run);
    length += run.str.length + (run.hasEOL ? 1 : 0);
    if (!run.hasEOL && index < items.length - 1) continue;
    if (runs.some(({ str }) => str.trim())) lines.push(lineOf(start, runs));
    runs = [];
    start = length;
  }

  measureColumns(lines.filter((line): line is Line => line !== null));
  const usual = usualLeading(lines);
  const blocks = [{ start: 0, entry: lines[0]?.entry ?? false }];
  for (let index = 1; index < lines.length; index += 1) {
    const above = lines[index - 1];
    const below = lines[index];
    if (above && below && startsBlock(above, below, usual)) {
      blocks.push({ start: below.start, entry: below.entry });
    }
  }
  return blocks;
}
