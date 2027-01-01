import { paintAnnotations } from "../annotations/paint";
import {
  annotationAt,
  COLORS,
  locate,
  type Passage,
  passageOf,
  placeText,
  rangeOf,
  type Span,
  spanOf,
} from "../annotations/passage";
import { chunkAt, type PlaybackChunk, sectionChunks } from "../audio/chunks";
import type { Annotation, Theme } from "../bindings";
import { openArchive } from "./archive";
import { sectionText, sourceImages, type TextAnchor, textNodes } from "./document";
import { clearHighlight, highlightRange, selectRange } from "./highlight";
import { bindPageTurns, textHitAt } from "./page-turn";
import { selectionOffset } from "./selection";
import { sentenceSpanAt } from "./sentence";
import type { PageLayout, PageState } from "./session";

type Frame = {
  id: string;
  /** Place in the reading order of the whole book. */
  index: number;
  title: string;
  element: HTMLIFrameElement;
  doc: Document;
  text: string;
  nodes: Text[];
  pages: number;
  anchors: (TextAnchor | undefined)[];
  stride: number;
  width: number;
  height: number;
  rtl: boolean;
  style: HTMLStyleElement;
  /** Whether highlights are on it, so an empty list still clears them. */
  painted?: boolean;
};
/** A right click on book text, in window coordinates. */
export type PassageHit = {
  point: { x: number; y: number };
  box: { x: number; y: number; width: number; height: number };
  passage: Passage;
  existing?: Annotation;
};
type Settings = { theme: Theme; font: number; width: number; height: number };
const GAP = 48;
/** Sections loaded and measured together; one animation frame per batch. */
const BATCH = 4;
const palettes = {
  light: ["#faf9f6", "#292721"],
  sepia: ["#f3ead7", "#463b2d"],
  dark: ["#1e2221", "#deded5"],
};

/**
 * Saved highlights inside a book frame, which cannot see the application's
 * variables. A missing role leaves its rule out.
 */
function highlightRules(role: (name: string) => string): string {
  const rule = (name: string, body: string, value: string) =>
    value ? `::highlight(tale-${name}){${body}${value}}` : "";
  return [
    ...COLORS.map((color) => rule(color, "background-color:", role(`--mark-${color}`))),
    rule("target", "background-color:", role("--mark-target")),
    rule("note", "text-decoration:underline dotted 2px ", role("--ink-soft")),
  ].join("");
}

/** Source offset where the text of `page` begins, or of the next page that has some. */
function textFrom(frame: Frame, page: number): number {
  const anchor = frame.anchors.slice(page).find((item) => item && item.image === undefined);
  return anchor?.offset ?? frame.text.length;
}

/**
 * Scriptless section frames share one measured viewport and source order.
 *
 * `open` shows the first page after loading a single section; `finish` loads the
 * others outwards from it. `frames` therefore always holds a run of neighbouring
 * sections in reading order, which is the whole book once `complete`.
 */
export class EpubLayout implements PageLayout {
  private frames: Frame[] = [];
  private complete = false;
  /** Font, palette, and viewport every frame must be measured with. */
  private settings?: Settings;
  private loads: Promise<unknown> = Promise.resolve();
  private shown?: TextAnchor;
  private arrival = Promise.resolve(false);
  private arrive: (more: boolean) => void = () => undefined;
  private archive?: Awaited<ReturnType<typeof openArchive>>;
  private sectionIndex = 0;
  private localPage = 0;
  private destroyed = false;
  private measured?: Settings;
  private chunkCache?: PlaybackChunk[];
  private elements = new Map<number, HTMLIFrameElement>();
  private annotations: readonly Annotation[] = [];
  /** The passage an open menu or note acts on. */
  private target?: Passage;
  constructor(
    private container: HTMLElement,
    private options: {
      onInteract?: () => void;
      onKey?: (event: KeyboardEvent) => void;
      onPassage?: (hit: PassageHit) => void;
    } = {},
  ) {}

  /** Shows these highlights, and `target` while a menu or note acts on it. */
  annotate(annotations: readonly Annotation[], target?: Passage): void {
    this.annotations = annotations;
    this.target = target;
    for (const frame of this.frames) this.paint(frame);
  }

  private paint(frame: Frame): void {
    const annotations = this.annotations.filter(({ section }) => section === frame.id);
    const target = this.target?.section === frame.id ? this.target : undefined;
    const painted = annotations.length > 0 || target !== undefined;
    // Most sections have nothing to show, nor anything to take away.
    if (!painted && !frame.painted) return;
    frame.painted = painted;
    paintAnnotations(
      frame.element.contentWindow as (Window & typeof globalThis) | null,
      placeText(frame.nodes),
      frame.text,
      annotations,
      target,
    );
  }

  /** Reads the text nodes again after marks split or joined them. */
  private remap(frame: Frame): void {
    frame.nodes = textNodes(frame.doc);
    this.paint(frame);
  }

  /** Drops the browser's own selection, which would cover a new highlight. */
  deselect(): void {
    for (const frame of this.frames) frame.doc.getSelection()?.removeAllRanges();
  }

  /** The visible book frame, to give the keyboard back to. */
  activeFrame(): HTMLElement | undefined {
    return this.frames[this.sectionIndex]?.element;
  }

  /**
   * The passage a right click means: the selection when the pointer is in it or on
   * no text at all, otherwise the clicked highlight, otherwise the sentence.
   */
  private passageAt(frame: Frame, event: MouseEvent): PassageHit | undefined {
    const { doc, id, text } = frame;
    const texts = placeText(frame.nodes);
    const selection = doc.getSelection();
    const selected =
      selection?.rangeCount && !selection.isCollapsed
        ? spanOf(selection.getRangeAt(0), texts)
        : undefined;
    const offset = textHitAt(doc, event.clientX, event.clientY)?.sourceOffset;
    const within = (span: Span) =>
      offset === undefined || (offset >= span.start && offset < span.end);
    let passage = selected && within(selected) ? passageOf(id, text, selected) : undefined;
    let existing: Annotation | undefined;
    if (passage) {
      const { start, end } = passage;
      existing = this.annotations.find(
        (item) => item.section === id && item.start === start && item.end === end,
      );
    } else if (offset !== undefined) {
      existing = annotationAt(this.annotations, id, text, offset);
      const span = (existing && locate(existing, text)) ?? sentenceSpanAt(doc, id, offset);
      passage = span && passageOf(id, text, span);
    }
    const shown = passage && rangeOf(passage, texts)?.getBoundingClientRect();
    if (!passage || !shown) return undefined;
    // Frame coordinates start at the frame; the menu lives in the window.
    const origin = frame.element.getBoundingClientRect();
    const left = Math.max(0, shown.left);
    const box = {
      x: origin.left + left,
      y: origin.top + shown.top,
      width: Math.min(frame.width, shown.right) - left,
      height: shown.height,
    };
    // The keyboard's menu key reports no useful point.
    const point =
      offset === undefined && !event.clientX && !event.clientY
        ? { x: box.x, y: box.y + box.height }
        : { x: origin.left + event.clientX, y: origin.top + event.clientY };
    return { point, box, passage, ...(existing && { existing }) };
  }

  sources() {
    return this.frames.map((frame) => ({
      id: frame.id,
      text: frame.text,
      images: sourceImages(frame.doc).length,
    }));
  }

  /** Every spoken chunk of the book, in reading order, built once it is complete. */
  chunks(): PlaybackChunk[] {
    if (!this.complete) return [];
    this.chunkCache ??= this.frames.flatMap((frame) => sectionChunks(frame.doc, frame.id));
    return this.chunkCache;
  }

  /**
   * Highlights the exact full source sentence at `sourceOffset` and reports a
   * v2 source anchor. Source text and pagination are unchanged; nothing starts
   * narration and no playback checkpoint is written here.
   */
  private selectSentence(sectionId: string, sourceOffset: number): void {
    const frame = this.frames.find((item) => item.id === sectionId);
    if (!frame) return;
    const span = sentenceSpanAt(frame.doc, frame.id, sourceOffset);
    if (!span) return;
    selectRange(frame.doc, span.start, span.end);
    // Wrapping split text nodes; offsets stay valid and the walk is rebuilt.
    this.remap(frame);
    const anchor: TextAnchor = {
      section: frame.id,
      offset: span.start,
      quote: frame.text.slice(span.start, span.start + 64),
    };
    this.container.dispatchEvent(new CustomEvent("epub-sentence", { detail: anchor }));
  }

  /** Shows the page holding a chunk's first characters. */
  showChunk(chunk: PlaybackChunk): PageState {
    const frame = this.frames.find((item) => item.id === chunk.section);
    if (!frame) throw new Error("The narrated page is no longer available.");
    highlightRange(frame.doc, chunk.start, chunk.end);
    // Wrapping split text nodes; offsets stay valid and the walk is rebuilt.
    this.remap(frame);
    return this.restore({
      section: chunk.section,
      offset: chunk.start,
      quote: frame.text.slice(chunk.start, chunk.start + 64),
    });
  }

  /** Shows the first page of `section`, or of the book, before loading the rest. */
  async open(
    bytes: number[] | ArrayBuffer,
    theme: Theme,
    font: number,
    section?: string,
  ): Promise<PageState> {
    this.archive = await openArchive(bytes);
    if (this.destroyed) {
      await this.archive.destroy();
      throw new Error("Reader closed while opening.");
    }
    this.settings = this.readSettings(theme, font);
    this.measured = this.settings;
    const { sections } = this.archive;
    let index = Math.max(
      0,
      sections.findIndex(({ id }) => id === section),
    );
    // A section may be blank; the first page is the first one with content.
    do {
      await this.loadBatch([index]);
      index += 1;
    } while (index < sections.length && !this.frames.some((frame) => frame.anchors.some(Boolean)));
    this.expectMore();
    return this.chapter(0);
  }

  /** Loads every other section, nearest first, keeping the shown page in place. */
  async finish(): Promise<PageState> {
    const last = (this.archive?.sections.length ?? 0) - 1;
    let before = (this.frames[0]?.index ?? 0) - 1;
    let after = (this.frames[this.frames.length - 1]?.index ?? last) + 1;
    const order: number[] = [];
    while (after <= last || before >= 0) {
      if (after <= last) order.push(after++);
      if (before >= 0) order.push(before--);
    }
    try {
      for (let at = 0; at < order.length; at += BATCH) {
        await this.loadBatch(order.slice(at, at + BATCH));
        const arrived = this.arrive;
        this.expectMore();
        arrived(true);
      }
      this.complete = true;
    } finally {
      this.arrive(false);
    }
    return this.show(this.sectionIndex, this.localPage, this.shown);
  }

  /** Arms the promise a page turn waits on at the edge of the loaded sections. */
  private expectMore(): void {
    this.arrival = new Promise((resolve) => {
      this.arrive = resolve;
    });
  }

  /** Loads and measures sections, then adds them in one step. */
  private async loadBatch(indexes: number[]): Promise<void> {
    const loaded = await Promise.all(indexes.map((index) => this.loadFrame(index)));
    let settings: Settings | undefined;
    // The reader may change the font or the window while these are measured.
    while (settings !== this.settings) {
      settings = this.settings;
      if (settings) await this.layOut(loaded, settings);
    }
    for (const frame of loaded) {
      const next = this.frames.findIndex((item) => item.index > frame.index);
      this.frames.splice(next < 0 ? this.frames.length : next, 0, frame);
      if (next >= 0 && next <= this.sectionIndex) this.sectionIndex += 1;
    }
  }

  private async loadFrame(index: number): Promise<Frame> {
    const section = this.archive?.sections[index];
    if (this.destroyed || !section) throw new Error("Reader closed while opening.");
    // The archive resolves shared resources once, so sections are unpacked in turn;
    // only the frames load side by side.
    const unpacked = this.loads.then(() => section.load());
    this.loads = unpacked;
    const url = await unpacked;
    if (this.destroyed) throw new Error("Reader closed while opening.");
    const element = document.createElement("iframe");
    element.title = "EPUB book content";
    // WebKit suppresses even parent-installed listeners without allow-scripts.
    // Publisher code remains forbidden by sanitizeSection and script-src 'none'.
    element.setAttribute("sandbox", "allow-same-origin allow-scripts");
    element.setAttribute("referrerpolicy", "no-referrer");
    element.className = "epub-frame";
    const loaded = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(
        () => reject(new Error("The EPUB section did not load.")),
        15000,
      );
      element.onload = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      element.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error("The EPUB section could not be rendered."));
      };
    });
    element.src = url;
    element.setAttribute("aria-hidden", "true");
    element.tabIndex = -1;
    const following = [...this.elements.keys()].filter((key) => key > index);
    this.elements.set(index, element);
    this.container.insertBefore(element, this.elements.get(Math.min(...following)) ?? null);
    await loaded;
    if (this.destroyed) {
      element.remove();
      throw new Error("Reader closed while opening.");
    }
    const doc = element.contentDocument;
    if (!doc?.body) throw new Error("The EPUB section has no readable document.");
    const style = doc.createElement("style");
    doc.head.append(style);
    bindPageTurns(
      doc,
      (delta) => {
        this.container.dispatchEvent(new CustomEvent("epub-turn", { detail: delta }));
      },
      (sourceOffset) => this.selectSentence(section.id, sourceOffset),
    );
    // Frame input cannot reach parent listeners, so the layout reports it.
    doc.addEventListener("pointerdown", () => this.options.onInteract?.(), { passive: true });
    doc.addEventListener("keydown", (event) => this.options.onKey?.(event));
    doc.addEventListener("selectionchange", () => {
      const offset = selectionOffset(doc);
      // Playback starts at an index into the whole book.
      const selected =
        offset === undefined || !this.complete
          ? undefined
          : chunkAt(this.chunks(), section.id, offset);
      this.container.dispatchEvent(new CustomEvent("epub-selection", { detail: selected }));
    });
    const frame: Frame = {
      id: section.id,
      index,
      title: doc.querySelector("h1,h2,title")?.textContent?.trim() || `Chapter ${index + 1}`,
      element,
      doc,
      text: sectionText(doc),
      nodes: textNodes(doc),
      pages: 1,
      anchors: [],
      stride: 1,
      width: 1,
      height: 1,
      rtl: doc.documentElement.dir === "rtl" || doc.body.dir === "rtl",
      style,
    };
    doc.addEventListener("contextmenu", (event) => {
      // The web view's own menu would offer to reload the app.
      event.preventDefault();
      const hit = this.passageAt(frame, event);
      if (hit) this.options.onPassage?.(hit);
    });
    this.overridePublisherStyles(frame);
    return frame;
  }

  /** Publisher rules cannot win over reader-owned font and palette settings. */
  private overridePublisherStyles(frame: Frame): void {
    const headings: Record<string, string> = {
      h1: "2em",
      h2: "1.6em",
      h3: "1.3em",
      h4: "1.15em",
      h5: "1em",
      h6: "1em",
    };
    for (const element of frame.doc.querySelectorAll<HTMLElement>("html,body,body *")) {
      if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
      element.style.setProperty("font-size", headings[element.localName] ?? "inherit", "important");
      element.style.setProperty("color", "inherit", "important");
      element.style.setProperty("background-color", "transparent", "important");
    }
  }

  /** Metrics and palette live in one stylesheet so a reflow rewrites it once per section. */
  private styleFrame(frame: Frame, theme: Theme, font: number): void {
    const host = getComputedStyle(this.container);
    // The application theme owns both the surrounding canvas and book colors.
    // Standalone layouts without theme tokens retain their default palette.
    const background = host.getPropertyValue("--canvas").trim() || palettes[theme][0];
    const color = host.getPropertyValue("--prose").trim() || palettes[theme][1];
    const { width, height } = frame;
    // A book without its own typeface reads in the same serif as the rest of Tale.
    frame.style.textContent = `:where(html){font-family:Georgia,"Times New Roman",serif}html{margin:0!important;padding:0!important;overflow:hidden!important;background:${background}!important;color:${color}!important;font-size:${font}px!important}body{margin:0!important;padding:0!important;width:${width}px!important;height:${height}px!important;min-height:0!important;max-height:${height}px!important;column-width:${width}px!important;column-gap:${GAP}px!important;column-fill:auto!important;font-size:1rem!important;line-height:1.65!important;overflow:visible!important}body *{color:inherit!important;background-color:transparent!important;max-width:100%!important}p,li,blockquote,td,div,span{font-size:inherit!important}h1{font-size:2em!important}h2{font-size:1.6em!important}h3{font-size:1.3em!important}img,svg{max-width:${width}px!important;max-height:${height}px!important;object-fit:contain;break-inside:avoid}h1,h2,h3{break-after:avoid}pre{white-space:pre-wrap!important}a{color:inherit!important}`;
    const spoken = host.getPropertyValue("--lamp-soft").trim() || "rgba(230,180,55,.38)";
    const line = host.getPropertyValue("--lamp").trim() || "#c08a1e";
    // Both marks can be on the page at once: only the spoken sentence is filled,
    // the saved one is underlined.
    frame.style.textContent += `mark{color:inherit!important}mark.tale-speaking{background:${spoken}!important;border-radius:2px}mark.tale-selected{background:transparent!important;text-decoration:underline 2px ${line}!important;text-underline-offset:.25em!important}`;
    frame.style.textContent += highlightRules((role) => host.getPropertyValue(role).trim());
    const root = frame.doc.documentElement;
    root.style.setProperty("font-size", `${font}px`, "important");
    root.style.setProperty("color", color, "important");
    root.style.setProperty("background-color", background, "important");
  }

  private readSettings(theme: Theme, font: number): Settings {
    if (!Number.isFinite(font) || font < 12 || font > 32)
      throw new Error("Font size must be between 12 and 32.");
    const width = Math.floor(this.container.clientWidth);
    const height = Math.floor(this.container.clientHeight);
    if (width < 120 || height < 120) throw new Error("The reading viewport is too small.");
    return { theme, font, width, height };
  }

  /** Paginates frames and finds the source text at the top of each of their pages. */
  private async layOut(frames: Frame[], settings: Settings): Promise<void> {
    const { theme, font, width, height } = settings;
    for (const frame of frames) {
      frame.element.width = String(width);
      frame.element.height = String(height);
      frame.width = width;
      frame.height = height;
      frame.stride = width + GAP;
      frame.element.contentWindow?.scrollTo(0, 0);
      this.styleFrame(frame, theme, font);
    }
    // Wait once for all of them, never one animation frame per section.
    await Promise.all(
      frames.map((frame) =>
        Promise.all([
          frame.doc.fonts?.ready,
          ...Array.from(frame.doc.images, (image) => image.decode().catch(() => undefined)),
        ]),
      ),
    );
    if (this.destroyed) throw new Error("Reader closed during layout.");
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (this.destroyed) throw new Error("Reader closed during layout.");
    for (const frame of frames) {
      clearHighlight(frame.doc);
      this.remap(frame);
      frame.pages = Math.max(1, Math.ceil((frame.doc.body.scrollWidth + GAP - 1) / frame.stride));
      if (frame.pages > 10000) throw new Error("The EPUB section exceeds the reader page limit.");
      frame.anchors = new Array(frame.pages);
      let offset = 0;
      for (const node of frame.nodes) {
        const start = offset;
        offset += node.length;
        if (!node.data.trim()) continue;
        const first = this.characterPage(frame, node, 0);
        const last = this.characterPage(frame, node, node.length - 1);
        if (first < 0 || last < 0) continue;
        for (let page = first; page <= last && page < frame.pages; page++) {
          if (frame.anchors[page]) continue;
          let low = 0;
          let high = node.length - 1;
          while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (this.characterPage(frame, node, middle) < page) low = middle + 1;
            else high = middle;
          }
          while (low < node.length && /\s/.test(node.data[low])) low++;
          if (low < node.length && this.characterPage(frame, node, low) === page) {
            frame.anchors[page] = {
              section: frame.id,
              offset: start + low,
              quote: frame.text.slice(start + low, start + low + 64),
            };
          }
        }
      }
      sourceImages(frame.doc).forEach((image, index) => {
        const page = this.rectanglePage(frame, image.getBoundingClientRect());
        if (page >= 0 && page < frame.pages && !frame.anchors[page])
          frame.anchors[page] = { section: frame.id, offset: 0, quote: "", image: index };
      });
    }
  }

  private rectanglePage(frame: Frame, rect: DOMRect): number {
    if (!rect.width && !rect.height) return -1;
    const scroll = frame.element.contentWindow?.scrollX ?? 0;
    const x = frame.rtl ? frame.width - rect.right - scroll : rect.left + scroll;
    return Math.max(0, Math.floor((x + 0.5) / frame.stride));
  }

  private characterPage(frame: Frame, node: Text, index: number): number {
    const range = frame.doc.createRange();
    range.setStart(node, index);
    range.setEnd(node, Math.min(node.length, index + 1));
    return this.rectanglePage(frame, range.getBoundingClientRect());
  }

  private show(section: number, page: number, restored?: TextAnchor): PageState {
    const frame = this.frames[section];
    const anchor = restored ?? frame?.anchors[page];
    if (!frame || !anchor)
      throw new Error(
        "This page has no restorable source location. Your saved place has been preserved.",
      );
    this.sectionIndex = section;
    this.localPage = page;
    this.shown = anchor;
    this.frames.forEach((item, index) => {
      item.element.classList.toggle("active", index === section);
      item.element.setAttribute("aria-hidden", String(index !== section));
      item.element.tabIndex = index === section ? 0 : -1;
    });
    frame.element.contentWindow?.scrollTo((frame.rtl ? -1 : 1) * page * frame.stride, 0);
    return {
      page: this.frames.slice(0, section).reduce((sum, item) => sum + item.pages, 0) + page + 1,
      total: this.frames.reduce((sum, item) => sum + item.pages, 0),
      chapter: section,
      chapters: this.frames.map((item) => item.title),
      anchor,
      text: { section: frame.id, start: textFrom(frame, page), end: textFrom(frame, page + 1) },
      ...(this.complete ? {} : { partial: true as const }),
    };
  }

  restore(anchor: TextAnchor): PageState {
    const index = this.frames.findIndex((frame) => frame.id === anchor.section);
    const frame = this.frames[index];
    if (!frame) throw new Error("The saved reading position is unavailable.");
    let page = -1;
    if (anchor.image !== undefined) {
      const image = sourceImages(frame.doc)[anchor.image];
      if (image) page = this.rectanglePage(frame, image.getBoundingClientRect());
    } else {
      if (anchor.selected) {
        const span = sentenceSpanAt(frame.doc, frame.id, anchor.offset);
        if (span?.start === anchor.offset) {
          selectRange(frame.doc, span.start, span.end);
          this.remap(frame);
        }
      }
      let offset = 0;
      for (const node of frame.nodes) {
        if (anchor.offset < offset + node.length) {
          page = this.characterPage(frame, node, anchor.offset - offset);
          break;
        }
        offset += node.length;
      }
    }
    if (page < 0 || page >= frame.pages)
      throw new Error(
        "The exact saved reading position is not visible. Your saved place has been preserved.",
      );
    return this.show(index, page, anchor);
  }

  /**
   * Turns at once whenever the next page is loaded, so callers never see an old
   * position; only the edge of the loaded sections waits for more to arrive.
   */
  turn(delta: number): PageState | Promise<PageState> {
    const state = this.showNext(delta);
    if (state) return state;
    return this.complete || this.endLoaded(delta)
      ? this.show(this.sectionIndex, this.localPage, this.shown)
      : this.turnWhenLoaded(delta);
  }

  /** Whether the book's own first or last section is loaded, so nothing more comes. */
  private endLoaded(delta: number): boolean {
    const last = (this.archive?.sections.length ?? 0) - 1;
    return delta < 0
      ? this.frames[0]?.index === 0
      : this.frames[this.frames.length - 1]?.index === last;
  }

  private showNext(delta: number): PageState | undefined {
    return this.showContent(this.sectionIndex, this.localPage + delta, delta < 0 ? -1 : 1);
  }

  private async turnWhenLoaded(delta: number): Promise<PageState> {
    while (await this.arrival) {
      const state = this.showNext(delta);
      if (state) return state;
      if (this.endLoaded(delta)) break;
    }
    return this.showNext(delta) ?? this.show(this.sectionIndex, this.localPage, this.shown);
  }

  chapter(index: number): PageState {
    return this.showContent(index, 0, 1) ?? this.showContent(index, -1, -1) ?? this.show(index, 0);
  }

  /**
   * Shows the first page with content at or beyond a place, crossing sections.
   * Pages without text or images have nothing to read and no place to save.
   */
  private showContent(section: number, page: number, step: 1 | -1): PageState | undefined {
    for (let index = section; index >= 0 && index < this.frames.length; index += step) {
      const { anchors, pages } = this.frames[index];
      let at = index === section ? page : step > 0 ? 0 : pages - 1;
      for (; at >= 0 && at < pages; at += step) if (anchors[at]) return this.show(index, at);
    }
    return undefined;
  }

  async reflow(theme: Theme, font: number, anchor: TextAnchor): Promise<PageState> {
    const settings = this.readSettings(theme, font);
    const metricsUnchanged =
      this.measured?.font === font &&
      this.measured.width === settings.width &&
      this.measured.height === settings.height;
    // Sections still loading are measured with these before they are added.
    this.settings = settings;
    if (metricsUnchanged) {
      // A palette change must not repaginate the whole book.
      for (const frame of this.frames) this.styleFrame(frame, theme, font);
    } else {
      await this.layOut([...this.frames], settings);
    }
    this.measured = settings;
    return this.restore(anchor);
  }
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.elements.forEach((element) => {
      element.remove();
    });
    this.elements.clear();
    this.frames = [];
    await this.archive?.destroy();
    this.archive = undefined;
  }
}
