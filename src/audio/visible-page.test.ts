import { describe, expect, it } from "vitest";
import { visiblePage } from "./visible-page";

const chunk = (section: string, start: number, end: number) => ({
  section,
  start,
  end,
  text: "x".repeat(end - start),
});
const chunks = [
  chunk("one", 0, 40),
  chunk("one", 41, 160),
  chunk("one", 161, 200),
  chunk("two", 0, 30),
];

describe("the visible page as a narration start", () => {
  it("starts at the first chunk that begins on the page, not the one running into it", () => {
    const page = visiblePage(chunks, { section: "one", start: 100, end: 200 });
    expect(page.first).toBe(2);
    expect([0, 1, 2, 3].map(page.shows)).toEqual([false, true, true, false]);
  });

  it("starts at the chunk covering the page when none begins there", () => {
    expect(visiblePage(chunks, { section: "one", start: 60, end: 100 }).first).toBe(1);
  });

  it("never treats a neighbour touching the page edge as visible", () => {
    const page = visiblePage(chunks, { section: "one", start: 0, end: 41 });
    expect([0, 1].map(page.shows)).toEqual([true, false]);
  });

  it("starts after a page without text, or at the given fallback", () => {
    const picture = visiblePage(chunks, { section: "one", start: 161, end: 161 });
    expect(picture.first).toBe(2);
    expect(picture.shows(2)).toBe(false);
    expect(visiblePage(chunks, { section: "none", start: 0, end: 9 }).first).toBeUndefined();
    expect(visiblePage(chunks, { section: "none", start: 0, end: 9 }, 3).first).toBe(3);
  });
});
