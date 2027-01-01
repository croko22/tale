import { describe, expect, it } from "vitest";
import {
  applyPdfSentenceHighlight,
  clearPdfSentenceHighlight,
  PDF_SENTENCE_MARK_CLASS,
  textOffsetInItem,
} from "./selection";

/** Builds a text layer with one positioned item span per provided text. */
function textLayer(...items: string[]): HTMLDivElement {
  const container = document.createElement("div");
  for (const [index, text] of items.entries()) {
    const span = document.createElement("span");
    span.dataset.pdfItem = String(index);
    span.textContent = text;
    container.append(span);
  }
  document.body.append(container);
  return container;
}

function markTexts(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(`mark.${PDF_SENTENCE_MARK_CLASS}`)).map(
    (mark) => mark.textContent ?? "",
  );
}

describe("PDF sentence highlight", () => {
  it("wraps only the selected span inside one text item", () => {
    const container = textLayer("Alpha bravo charlie");
    const marks = applyPdfSentenceHighlight(container, {
      from: { item: 0, offset: 6 },
      to: { item: 0, offset: 11 },
    });

    expect(marks).toHaveLength(1);
    expect(markTexts(container)).toEqual(["bravo"]);
    expect(container.textContent).toBe("Alpha bravo charlie");
  });

  it("wraps a sentence that spans adjacent PDF.js items", () => {
    const container = textLayer("Alpha bravo", " charlie delta");
    applyPdfSentenceHighlight(container, {
      from: { item: 0, offset: 6 },
      to: { item: 1, offset: 8 },
    });

    expect(markTexts(container)).toEqual(["bravo", " charlie"]);
    expect(container.textContent).toBe("Alpha bravo charlie delta");
  });

  it("wraps to the end of the final item when the span ends there", () => {
    const container = textLayer("Alpha bravo", " charlie delta");
    applyPdfSentenceHighlight(container, {
      from: { item: 0, offset: 6 },
      to: { item: 1, offset: " charlie delta".length },
    });

    expect(markTexts(container)).toEqual(["bravo", " charlie delta"]);
    expect(container.textContent).toBe("Alpha bravo charlie delta");
  });

  it("clears the mark and merges the item text back together", () => {
    const container = textLayer("Alpha bravo charlie");
    applyPdfSentenceHighlight(container, {
      from: { item: 0, offset: 6 },
      to: { item: 0, offset: 11 },
    });

    clearPdfSentenceHighlight(container);

    expect(markTexts(container)).toEqual([]);
    const item = container.querySelector<HTMLElement>('[data-pdf-item="0"]');
    expect(item?.textContent).toBe("Alpha bravo charlie");
    expect(item?.childNodes).toHaveLength(1);
  });

  it("ignores a span whose PDF.js item is missing", () => {
    const container = textLayer("Alpha bravo");
    const marks = applyPdfSentenceHighlight(container, {
      from: { item: 4, offset: 0 },
      to: { item: 5, offset: 3 },
    });

    expect(marks).toEqual([]);
    expect(markTexts(container)).toEqual([]);
  });

  it("maps a caret text node and offset to the item's UTF-16 offset", () => {
    const container = textLayer("Alpha bravo");
    const item = container.querySelector<HTMLElement>('[data-pdf-item="0"]');
    if (!item) throw new Error("item missing");
    const prefix = document.createTextNode("Alpha ");
    const suffix = document.createTextNode("bravo");
    item.replaceChildren(prefix, suffix);

    expect(textOffsetInItem(item, prefix, 6)).toBe(6);
    expect(textOffsetInItem(item, suffix, 2)).toBe(8);
    expect(textOffsetInItem(item, document.createTextNode("elsewhere"), 0)).toBe(-1);
  });
});
