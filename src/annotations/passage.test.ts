import { afterEach, describe, expect, it } from "vitest";
import type { Annotation } from "../bindings";
import { annotationAt, locate, passageOf, placeText, rangeOf, spanOf } from "./passage";

const highlight = (start: number, end: number, quote: string, id = 1): Annotation => ({
  id,
  bookId: 1,
  section: "one",
  start,
  end,
  quote,
  color: "yellow",
  note: "",
  createdAt: 1,
  updatedAt: 1,
});

/** "First part" across inline markup, then a second paragraph. */
function page() {
  document.body.innerHTML = "<p>First <em>part</em></p><p>Second</p>";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return placeText(nodes);
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("passages in rendered text", () => {
  it("maps a selection across markup to source offsets and back", () => {
    const texts = page();
    const range = document.createRange();
    range.setStart(texts[0].node, 2);
    range.setEnd(texts[2].node, 3);
    const span = spanOf(range, texts);
    expect(span).toEqual({ start: 2, end: 13 });
    expect(span && rangeOf(span, texts)?.toString()).toBe("rst partSec");
  });

  it("covers whole nodes when the selection ends between elements", () => {
    const texts = page();
    const range = document.createRange();
    range.selectNode(document.body.children[0]);
    expect(spanOf(range, texts)).toEqual({ start: 0, end: 10 });
  });

  it("finds nothing for a caret or for text that is not rendered", () => {
    const texts = page();
    const caret = document.createRange();
    caret.setStart(texts[0].node, 2);
    expect(spanOf(caret, texts)).toBeUndefined();
    expect(rangeOf({ start: 90, end: 95 }, texts)).toBeUndefined();
  });

  it("trims blank edges and refuses blank or oversized passages", () => {
    expect(passageOf("one", "a  word  b", { start: 1, end: 9 })).toEqual({
      section: "one",
      start: 3,
      end: 7,
      quote: "word",
    });
    expect(passageOf("one", "a    b", { start: 1, end: 5 })).toBeUndefined();
    const long = "x".repeat(20_001);
    expect(passageOf("one", long, { start: 0, end: long.length })).toBeUndefined();
  });
});

describe("saved highlights in the current text", () => {
  it("keeps exact offsets, even when the same words appear elsewhere", () => {
    expect(locate(highlight(4, 7, "cat"), "cat cat")).toEqual({ start: 4, end: 7 });
  });

  it("follows moved text to its nearest copy", () => {
    expect(locate(highlight(10, 13, "cat"), "cat ...... cat")).toEqual({ start: 11, end: 14 });
    expect(locate(highlight(5, 8, "cat"), "...cat.......... cat")).toEqual({ start: 3, end: 6 });
  });

  it("shows nothing when the text is gone", () => {
    expect(locate(highlight(0, 3, "cat"), "dog")).toBeUndefined();
  });

  it("finds the shortest highlight under a point, in its own section only", () => {
    const text = "one two three";
    const long = highlight(0, 13, text, 1);
    const short = highlight(4, 7, "two", 2);
    expect(annotationAt([short, long], "one", text, 5)?.id).toBe(2);
    expect(annotationAt([short, long], "one", text, 1)?.id).toBe(1);
    expect(annotationAt([short, long], "one", text, 7)?.id).toBe(1);
    expect(annotationAt([short, long], "two", text, 5)).toBeUndefined();
  });
});
