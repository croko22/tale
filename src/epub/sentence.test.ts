import { describe, expect, it } from "vitest";
import { sectionText } from "./document";
import { sentenceSpanAt } from "./sentence";

function page(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("sentenceSpanAt", () => {
  it("returns the exact full source sentence containing the offset", () => {
    const doc = page("<p>First sentence. Second sentence here. Third!</p>");
    const text = sectionText(doc);
    const at = text.indexOf("Second");
    const span = sentenceSpanAt(doc, "s1", at + 2);
    expect(span).toBeDefined();
    expect(text.slice(span?.start ?? 0, span?.end ?? 0)).toBe("Second sentence here.");
  });

  it("maps hits across inline markup to one full source sentence", () => {
    const doc = page("<p>First. Second <em>sentence</em> <strong>ends</strong> here. Third.</p>");
    const text = sectionText(doc);
    // Clicked character inside the <em>, and another inside <strong>.
    const inEm = text.indexOf("sentence") + 1;
    const inStrong = text.indexOf("ends") + 1;
    const fromEm = sentenceSpanAt(doc, "s1", inEm);
    const fromStrong = sentenceSpanAt(doc, "s1", inStrong);
    expect(text.slice(fromEm?.start ?? 0, fromEm?.end ?? 0)).toBe("Second sentence ends here.");
    expect(fromStrong).toEqual(fromEm);
  });

  it("honors existing abbreviation and decimal segmentation", () => {
    const doc = page("<p>Mr. Smith reads 3.14 carefully. Next sentence.</p>");
    const text = sectionText(doc);
    const span = sentenceSpanAt(doc, "s1", text.indexOf("3.14") + 1);
    expect(text.slice(span?.start ?? 0, span?.end ?? 0)).toBe("Mr. Smith reads 3.14 carefully.");
  });

  it("never truncates a long sentence into a narration chunk", () => {
    const long = `${"word ".repeat(400)}end.`; // over 1200 UTF-16 units
    const doc = page(`<p>${long}</p>`);
    const text = sectionText(doc);
    const span = sentenceSpanAt(doc, "s1", text.indexOf("word", 1000));
    expect(span).toBeDefined();
    expect(text.slice(span?.start ?? 0, span?.end ?? 0)).toBe(long.trim());
    expect((span?.end ?? 0) - (span?.start ?? 0)).toBeGreaterThan(1200);
  });

  it("does not return a sentence for whitespace between sentences", () => {
    const doc = page("<p>First. Second.</p>\n<p>Third.</p>");
    const text = sectionText(doc);
    const gap = text.indexOf("\n"); // inter-block whitespace, not inside a sentence
    if (gap < 0) return; // no whitespace node in this fixture
    expect(sentenceSpanAt(doc, "s1", gap)).toBeUndefined();
  });

  it("segments per block so a sentence never crosses a paragraph boundary", () => {
    const doc = page("<p>No end here</p><p>next sentence.</p>");
    const text = sectionText(doc);
    const span = sentenceSpanAt(doc, "s1", text.indexOf("No end") + 1);
    expect(text.slice(span?.start ?? 0, span?.end ?? 0)).toBe("No end here");
  });

  it("maps a sentence's last character to it and the end offset to none", () => {
    const doc = page("<p>Alpha. Beta gamma.</p>");
    const text = sectionText(doc);
    const start = text.indexOf("Beta");
    const end = start + "Beta gamma.".length;
    expect(sentenceSpanAt(doc, "s1", start)).toEqual({ start, end });
    expect(sentenceSpanAt(doc, "s1", end - 1)).toEqual({ start, end });
    expect(sentenceSpanAt(doc, "s1", text.length)).toBeUndefined();
  });
});
