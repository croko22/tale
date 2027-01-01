import { describe, expect, it } from "vitest";
import { decodePosition, encodePosition, sanitizeSection, sectionText } from "./document";

describe("structured EPUB source documents", () => {
  it("keeps publisher paragraphs, headings, images and emphasis without sentence wrapping", () => {
    const html = sanitizeSection(
      '<h1>A title</h1><p>First sentence. <em>Second sentence.</em></p><img src="blob:cover" alt="Cover">',
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("h1")?.textContent).toBe("A title");
    expect(doc.querySelectorAll("p")).toHaveLength(1);
    expect(doc.querySelector("em")?.textContent).toBe("Second sentence.");
    expect(doc.querySelector("img")?.getAttribute("src")).toBe("blob:cover");
    expect(doc.querySelector("button")).toBeNull();
  });

  it("denies scripts, document navigation, remote resources and privileged content before rendering", () => {
    const html = sanitizeSection(
      '<base href="https://remote.invalid"><meta http-equiv="refresh" content="0;url=https://remote.invalid"><script>parent.__TAURI__.invoke("x")</script><p onclick="alert(1)">Safe</p><iframe src="https://remote.invalid"></iframe><form><input></form><img src="https://remote.invalid/tracker"><link rel="stylesheet" href="https://remote.invalid/style"><a href="javascript:alert(1)">Bad</a>',
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("script,iframe,form,input,base,[onclick]")).toBeNull();
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.querySelector('[src^="https:"],[href^="https:"],[href^="javascript:"]')).toBeNull();
    const policy = doc.head.firstElementChild;
    expect(policy?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(policy?.getAttribute("content")).toContain("script-src 'none'");
    expect(policy?.getAttribute("content")).toContain("connect-src 'none'");
    expect(doc.querySelectorAll('meta[http-equiv="refresh"]')).toHaveLength(0);
  });

  it("validates source text positions exactly without clamping legacy or damaged checkpoints", () => {
    const doc = new DOMParser().parseFromString("<h1>Title</h1><p>First. Second.</p>", "text/html");
    const text = sectionText(doc);
    const sections = [{ id: "chapter.xhtml", text, images: 0 }];
    const anchor = { section: "chapter.xhtml", offset: text.indexOf("Second"), quote: "Second." };
    const value = encodePosition("hash", anchor);
    expect(decodePosition(value, 2, "hash", sections)).toEqual(anchor);
    expect(() => decodePosition(value, 2, "different", sections)).toThrow(/saved reading position/);
    expect(() => decodePosition("chapter:0", 1, "hash", sections)).toThrow(
      /saved reading position/,
    );
    expect(() => decodePosition(value, 2, "hash", [{ ...sections[0], text: "changed" }])).toThrow();
    expect(() => decodePosition('{"offset":-1}', 2, "hash", sections)).toThrow();
  });
  it("retains explicit sentence selection in v2 without changing plain or image anchors", () => {
    const text = "A sentence.";
    const sections = [{ id: "one", text, images: 1 }];
    const plain = { section: "one", offset: 0, quote: text };
    const selected = { ...plain, selected: true } as const;
    const image = { section: "one", offset: 0, quote: "", image: 0 };
    expect(decodePosition(encodePosition("hash", selected), 2, "hash", sections)).toEqual(selected);
    expect(decodePosition(encodePosition("hash", plain), 2, "hash", sections)).toEqual(plain);
    expect(decodePosition(encodePosition("hash", image), 2, "hash", sections)).toEqual(image);
  });
});
