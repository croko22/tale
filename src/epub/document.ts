import DOMPurify from "dompurify";

/** A source-text anchor, independent of viewport pagination. */
export type TextAnchor = {
  section: string;
  offset: number;
  quote: string;
  image?: number;
  /** Explicit manual sentence selection, not an ordinary page or speech checkpoint. */
  selected?: true;
};
export type SourceSection = { id: string; text: string; images: number };

export const DOCUMENT_CSP =
  "default-src 'none'; script-src 'none'; connect-src 'none'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** Sanitize before the document can be attached to any browsing context. */
export function sanitizeSection(markup: string): string {
  const clean = DOMPurify.sanitize(markup, {
    WHOLE_DOCUMENT: true,
    ADD_TAGS: ["link"],
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "meta",
      "base",
      "audio",
      "video",
      "foreignObject",
      "animate",
      "set",
    ],
    FORBID_ATTR: ["srcset", "ping", "autofocus", "contenteditable", "download"],
    ALLOWED_URI_REGEXP: /^(?:blob:|data:image\/|#|[^:/?#]+(?:[/?#]|$))/i,
  });
  const doc = new DOMParser().parseFromString(clean, "text/html");
  for (const element of doc.querySelectorAll("img,[src],[href],[xlink\\:href],[background]")) {
    for (const name of ["src", "href", "xlink:href", "background"]) {
      const value = element.getAttribute(name);
      if (!value) continue;
      const embedded =
        value.startsWith("blob:") ||
        /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml);/i.test(value);
      const anchor =
        element.localName === "a" &&
        name === "href" &&
        !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value.trim());
      if (!embedded && !anchor) element.removeAttribute(name);
    }
    if (element.localName === "link" && element.getAttribute("rel") !== "stylesheet")
      element.remove();
    // A stripped remote image must not leave an empty column at a page edge.
    if (element.localName === "img" && !element.hasAttribute("src")) element.remove();
  }
  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = DOCUMENT_CSP;
  doc.head.prepend(policy);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/** Text nodes retain source order and whitespace, never generated CSS text. */
export function textNodes(doc: Document): Text[] {
  const nodes: Text[] = [];
  const walker = doc.createTreeWalker(doc.body, 4);
  let node = walker.nextNode();
  while (node) {
    if (!node.parentElement?.closest("style,script,noscript")) nodes.push(node as Text);
    node = walker.nextNode();
  }
  return nodes;
}

export function sectionText(doc: Document): string {
  return textNodes(doc)
    .map((node) => node.data)
    .join("");
}

/** Source graphics include standalone SVG covers, not only HTML images. */
export function sourceImages(doc: Document): Element[] {
  // Keep existing HTML-image locator indexes stable when adding SVG support.
  return [
    ...Array.from(doc.images),
    ...Array.from(doc.querySelectorAll("svg")).filter(
      (element) => !element.parentElement?.closest("svg"),
    ),
  ];
}

export function encodePosition(hash: string, anchor: TextAnchor): string {
  return JSON.stringify({ kind: "epub-text", hash, ...anchor });
}

/** The section a saved position names, so it can be loaded before the others. */
export function savedSection(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const { section } = JSON.parse(value) as { section?: unknown };
    return typeof section === "string" ? section : undefined;
  } catch {
    return undefined;
  }
}

/** Legacy or invalid positions fail closed, without mutating the checkpoint. */
export function decodePosition(
  value: string | null,
  version: number,
  hash: string,
  sections: SourceSection[],
): TextAnchor {
  const invalid = () =>
    new Error(
      "The exact saved reading position could not be restored. Your saved place has been preserved.",
    );
  if (!value || value.length > 4096 || version !== 2) throw invalid();
  let position: unknown;
  try {
    position = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!position || typeof position !== "object") throw invalid();
  const p = position as Record<string, unknown>;
  const section = sections.find((item) => item.id === p.section);
  if (
    p.kind !== "epub-text" ||
    p.hash !== hash ||
    !section ||
    typeof p.offset !== "number" ||
    !Number.isSafeInteger(p.offset) ||
    p.offset < 0 ||
    p.offset > section.text.length ||
    typeof p.quote !== "string"
  )
    throw invalid();
  if (p.image !== undefined) {
    if (
      typeof p.image !== "number" ||
      !Number.isSafeInteger(p.image) ||
      p.image < 0 ||
      p.image >= section.images ||
      p.quote !== ""
    )
      throw invalid();
    return { section: section.id, offset: p.offset, quote: "", image: p.image };
  }
  if (!p.quote || section.text.slice(p.offset, p.offset + 64) !== p.quote) throw invalid();
  const anchor: TextAnchor = { section: section.id, offset: p.offset, quote: p.quote };
  if (p.selected === true) anchor.selected = true;
  return anchor;
}
