import { describe, expect, it } from "vitest";
import { selectionOffset } from "./selection";

describe("Read from here source selection", () => {
  it("uses source text offsets across inline markup without counting publisher styles", () => {
    document.body.innerHTML = "<style>p{color:red}</style><p>First. <em>Second.</em></p>";
    const node = document.querySelector("em")?.firstChild;
    if (!node) throw new Error("missing fixture text");
    const range = document.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 5);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    expect(selectionOffset(document)).toBe(8);
    document.getSelection()?.removeAllRanges();
    expect(selectionOffset(document)).toBeUndefined();
    document.body.innerHTML = "";
  });
});
