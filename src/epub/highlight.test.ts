import { describe, expect, it } from "vitest";
import { sectionText, textNodes } from "./document";
import {
  clearHighlight,
  clearSelection,
  highlightRange,
  SELECTED_CLASS,
  SPEAKING_CLASS,
  selectRange,
} from "./highlight";

function page(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("speaking highlight", () => {
  it("marks exactly the spoken range across inline elements", () => {
    const doc = page("<p>First sentence. Second <em>sentence</em> ends.</p>");
    const text = sectionText(doc);
    const start = text.indexOf("Second");
    const end = text.indexOf("ends.") + "ends.".length;
    highlightRange(doc, start, end);
    const marks = doc.querySelectorAll(`mark.${SPEAKING_CLASS}`);
    expect(marks.length).toBeGreaterThan(0);
    const marked = Array.from(marks, (mark) => mark.textContent).join("");
    expect(marked).toBe(text.slice(start, end));
    expect(sectionText(doc)).toBe(text);
  });

  it("keeps one mark when the spoken chunk changes", () => {
    const doc = page("<p>One. Two. Three.</p>");
    highlightRange(doc, 0, 4);
    highlightRange(doc, 5, 9);
    const marked = Array.from(
      doc.querySelectorAll(`mark.${SPEAKING_CLASS}`),
      (mark) => mark.textContent,
    );
    expect(marked).toEqual(["Two."]);
  });

  it("restores plain text and source nodes after clearing", () => {
    const doc = page("<p>One. Two.</p>");
    const before = sectionText(doc);
    const nodesBefore = textNodes(doc).length;
    highlightRange(doc, 0, 4);
    clearHighlight(doc);
    expect(doc.querySelector(`mark.${SPEAKING_CLASS}`)).toBeNull();
    expect(sectionText(doc)).toBe(before);
    expect(textNodes(doc).length).toBe(nodesBefore);
  });
});

describe("selected sentence highlight", () => {
  it("marks exactly the full source sentence across inline elements", () => {
    const doc = page("<p>First. Second <em>sentence</em> <strong>ends</strong> here.</p>");
    const text = sectionText(doc);
    const start = text.indexOf("Second");
    const end = text.indexOf("here.") + "here.".length;
    selectRange(doc, start, end);
    const marks = doc.querySelectorAll(`mark.${SELECTED_CLASS}`);
    expect(marks.length).toBeGreaterThan(0);
    expect(Array.from(marks, (mark) => mark.textContent).join("")).toBe(text.slice(start, end));
    expect(sectionText(doc)).toBe(text);
  });

  it("coexists with the speaking mark and only clears itself", () => {
    const doc = page("<p>One. Two. Three.</p>");
    highlightRange(doc, 5, 9);
    selectRange(doc, 0, 4);
    expect(
      Array.from(doc.querySelectorAll(`mark.${SPEAKING_CLASS}`), (mark) => mark.textContent),
    ).toEqual(["Two."]);
    expect(
      Array.from(doc.querySelectorAll(`mark.${SELECTED_CLASS}`), (mark) => mark.textContent),
    ).toEqual(["One."]);
    clearSelection(doc);
    expect(doc.querySelector(`mark.${SELECTED_CLASS}`)).toBeNull();
    expect(doc.querySelector(`mark.${SPEAKING_CLASS}`)?.textContent).toBe("Two.");
    expect(sectionText(doc)).toBe("One. Two. Three.");
  });

  it("replaces an earlier selection with the newest sentence", () => {
    const doc = page("<p>One. Two. Three.</p>");
    selectRange(doc, 0, 4);
    selectRange(doc, 10, 16);
    expect(
      Array.from(doc.querySelectorAll(`mark.${SELECTED_CLASS}`), (mark) => mark.textContent),
    ).toEqual(["Three."]);
    expect(sectionText(doc)).toBe("One. Two. Three.");
  });

  it("keeps the selection when a reflow clears only the speaking mark", () => {
    const doc = page("<p>One. Two. Three.</p>");
    selectRange(doc, 5, 9);
    highlightRange(doc, 0, 4);
    clearHighlight(doc); // what measure() does during a reflow
    expect(
      Array.from(doc.querySelectorAll(`mark.${SELECTED_CLASS}`), (mark) => mark.textContent).join(
        "",
      ),
    ).toBe("Two.");
    expect(sectionText(doc)).toBe("One. Two. Three.");
  });
});
