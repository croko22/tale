import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import type { PlaybackChunk } from "../audio/chunks";
import type { NarrationController } from "../audio/narration";
import { visiblePage } from "../audio/visible-page";
import type { Book_Serialize } from "../bindings";
import { Icon } from "../components/ui/Icon";
import { ViewControls } from "../components/ui/ViewControls";
import { ImportedReader } from "../ImportedReader";
import { errorMessage } from "../library";
import type { Appearance } from "../primitives/createAppearance";
import type { Reader } from "../reader";
import { createRenderGate } from "./bounds";
import { PdfDocumentSession } from "./document";
import { commandPdfSourceGateway, type PdfSourceGateway } from "./gateway";
import { resolveLegacyPdfPosition } from "./legacy-position";
import {
  collectPdfNarration,
  type PdfNarrationText,
  pdfChunkAt,
  sentenceOfChunk,
} from "./narration";
import {
  applyPdfSentenceHighlight,
  clearPdfSentenceHighlight,
  textOffsetInItem,
} from "./selection";
import {
  decodePdfAnchor,
  encodePdfAnchor,
  PDF_ANCHOR_VERSION,
  type PdfTextAnchor,
  resolvePdfAnchor,
} from "./text-position";
import { findSentenceAtPoint, type PdfSentenceRange } from "./text-runs";
import "./pdf.css";

type PdfMode = "loading" | "canvas" | "text";

/** Honest copy for a saved position that cannot be shown exactly. */
const RESTORE_NOTICE = "The saved PDF position could not be restored. It has been left unchanged.";

/** Copy when the selected sentence cannot be encoded without guessing. */
const SELECT_NOTICE =
  "The selected sentence could not be saved. Your previous position is unchanged.";

/** One sentence restored from a v1 row, already validated against the page. */
type RestoreMark = PdfSentenceRange;

/** The page and optional exact mark a saved position resolves to. */
type PendingRestore = {
  page: number;
  anchor?: PdfTextAnchor;
  mark?: RestoreMark;
};

/** A caret reported by the browser's hit-testing API. */
type CaretPoint = { node: Node; offset: number };

/** Width of the root document's vertical scrollbar, in CSS pixels. */
function rootScrollbarWidth(): number {
  if (typeof window === "undefined" || typeof document === "undefined") return 0;
  return Math.max(0, window.innerWidth - document.documentElement.clientWidth);
}

/** Schedules a post-layout frame, with a timer fallback for non-visual hosts. */
function requestFitFrame(callback: () => void): number {
  if (typeof requestAnimationFrame === "function") return requestAnimationFrame(callback);
  return globalThis.setTimeout(callback, 16) as unknown as number;
}

/** Cancels a frame scheduled by {@link requestFitFrame}. */
function cancelFitFrame(id: number): void {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  else globalThis.clearTimeout(id);
}

export type PdfReaderProps = {
  reader: Reader;
  book: Book_Serialize;
  appearance: Appearance;
  onClose: () => void;
  /** Test seam for the byte source; defaults to the typed Tauri command. */
  sourceGateway?: PdfSourceGateway;
  /** Application-owned playback; absent where speech is unavailable. */
  narration?: NarrationController;
};

/** Reading a long document's text takes a moment; short ones never show the notice. */
const LISTEN_NOTICE_DELAY = 600;

/**
 * Renders an imported PDF as its real pages: a PDF.js canvas plus a selectable
 * text layer, one visible page at a time. When the byte source is rejected
 * (for example above the IPC cap) or PDF.js cannot initialize, it falls back to
 * the existing extracted-text reader so the document stays usable.
 *
 * One explicit click on a text-layer sentence marks it visibly and queues the
 * exact page/UTF-16 sentence span as a version-3 checkpoint through the reader's
 * ordered write chain. A saved v3 anchor or an exact v1 sentence restores its
 * physical page and mark on open. Nothing is written by opening, closing,
 * navigation, or a failed restore, so an existing checkpoint is never replaced.
 *
 * With `narration`, the whole document's sentences are collected in the
 * background and offered to the player. Playback then turns pages, moves the
 * mark, and owns the checkpoint until it is paused.
 */
export function PdfReader(props: PdfReaderProps) {
  if (props.book.format !== "pdf") {
    return (
      <ImportedReader reader={props.reader} appearance={props.appearance} onClose={props.onClose} />
    );
  }

  const gateway = props.sourceGateway ?? commandPdfSourceGateway;
  const [mode, setMode] = createSignal<PdfMode>("loading");
  const [pageNumber, setPageNumber] = createSignal(1);
  const [pageCount, setPageCount] = createSignal(0);
  const [hasText, setHasText] = createSignal(false);
  const [rendered, setRendered] = createSignal(false);
  const [renderError, setRenderError] = createSignal<string>();
  const [restoreNotice, setRestoreNotice] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [pageSentences, setPageSentences] = createSignal<PdfSentenceRange[]>([]);
  const [renderedPage, setRenderedPage] = createSignal(0);

  let canvasEl: HTMLCanvasElement | undefined;
  let photoEl: HTMLCanvasElement | undefined;
  let textEl: HTMLDivElement | undefined;
  let stageEl: HTMLDivElement | undefined;
  let session: PdfDocumentSession | undefined;
  let generation = 0;
  let disposed = false;
  let pressOrigin: { x: number; y: number } | undefined;
  let pendingRestore: PendingRestore | undefined;
  // The sentence currently marked on `activeMark.page`, kept so a re-fit can
  // restore the visible selection without writing a checkpoint.
  let activeMark: { page: number; range: PdfSentenceRange } | undefined;
  // Width used by the last successful paint; a re-fit only runs when it changes.
  let paintedWidth = 0;
  // Root scrollbar width at that paint, used to ignore scrollbar-only moves.
  let paintedScrollbar = 0;
  // A container change that arrived mid-paint; retried once after it lands.
  let refitRequested = false;
  // Coalesced settle check: one frame at a time until the stage width is stable.
  let settleFrame = 0;
  let settleWidth = -1;
  const gate = createRenderGate();
  const [listenPage, setListenPage] = createSignal(0);
  let spoken: PdfNarrationText | undefined;
  let detachNarration: (() => void) | undefined;

  function enterFallback() {
    if (disposed) return;
    gate.cancel();
    // Ownership of the v1 row goes back to the extracted-text reader.
    props.reader.releasePdfPosition();
    void props.reader.loadText();
    setMode("text");
    setBusy(false);
    setRenderError(undefined);
    setPageSentences([]);
    setRenderedPage(0);
    pendingRestore = undefined;
    activeMark = undefined;
    paintedWidth = 0;
    paintedScrollbar = 0;
    refitRequested = false;
    if (settleFrame) {
      cancelFitFrame(settleFrame);
      settleFrame = 0;
    }
    settleWidth = -1;
    const closing = session;
    session = undefined;
    if (closing) void closing.destroy();
  }

  async function resolveRestore(document: PdfDocumentSession, count: number): Promise<void> {
    const progress = props.book.progress;
    if (!progress) return;

    if (progress.locatorVersion === PDF_ANCHOR_VERSION) {
      try {
        const anchor = decodePdfAnchor(
          progress.locator,
          progress.locatorVersion,
          props.book.contentHash,
          count,
        );
        pendingRestore = { page: anchor.page, anchor };
      } catch {
        setRestoreNotice(RESTORE_NOTICE);
      }
      return;
    }

    if (progress.locatorVersion === 1) {
      // A v1 row needs the extracted chapters to prove its physical page.
      await props.reader.loadText();
      if (disposed) return;
      const resolution = await resolveLegacyPdfPosition(
        {
          locator: progress.locator,
          locatorVersion: progress.locatorVersion,
          sentenceIndex: progress.sentenceIndex,
        },
        props.reader.chapters(),
        count,
        (page) => document.pageRuns(page),
      ).catch(() => ({ status: "unresolved" as const, reason: "load-failed" as const }));
      if (disposed) return;
      if (resolution.status === "sentence") {
        pendingRestore = {
          page: resolution.page,
          mark: {
            text: resolution.text,
            start: resolution.start,
            end: resolution.end,
            from: resolution.from,
            to: resolution.to,
          },
        };
      } else if (resolution.status === "page") {
        pendingRestore = { page: resolution.page };
      } else {
        setRestoreNotice(RESTORE_NOTICE);
      }
      return;
    }

    setRestoreNotice(RESTORE_NOTICE);
  }

  /** Offers the document to the player once the sentences of every page are known. */
  async function prepareNarration(document: PdfDocumentSession): Promise<void> {
    if (!props.narration) return;
    let read = 0;
    const notice = globalThis.setTimeout(() => setListenPage(read), LISTEN_NOTICE_DELAY);
    try {
      const text = await collectPdfNarration({
        hash: props.book.contentHash,
        pageCount: document.pageCount,
        pageRuns: (page) => document.pageRuns(page),
        cancelled: () => disposed || session !== document,
        onPage: (page) => {
          read = page;
          if (listenPage()) setListenPage(page);
        },
      });
      // A document without text is still offered: its empty claim replaces the
      // previous book, which Play would otherwise continue.
      if (!text) return;
      spoken = text;
      const page = pageNumber();
      const offset = activeMark?.page === page ? activeMark.range.start : 0;
      detachNarration = props.narration.attachReader(
        props.book,
        text.chunks,
        pdfChunkAt(text.chunks, page, offset),
        followNarration,
        () => {
          const page = pageNumber();
          const next = pdfChunkAt(text.chunks, page, 0);
          return visiblePage(
            text.chunks,
            { section: String(page), start: 0, end: Number.POSITIVE_INFINITY },
            // After the last page with text there is nothing ahead to offer.
            Number(text.chunks[next]?.section) > page ? next : undefined,
          );
        },
      );
    } finally {
      globalThis.clearTimeout(notice);
      setListenPage(0);
    }
  }

  /** Shows the sentence being spoken, turning to its page when needed. */
  function followNarration(chunk: PlaybackChunk): void {
    const range = spoken && sentenceOfChunk(spoken.sentences, chunk);
    if (!range) return;
    const page = Number(chunk.section);
    pendingRestore = undefined;
    setRestoreNotice(undefined);
    activeMark = { page, range };
    // Painting the page applies the mark, also when a paint is already running.
    if (page !== pageNumber()) setPageNumber(page);
    else if (rendered() && renderedPage() === page) showMark(range);
  }

  /** Replaces the visible mark and scrolls it into view. */
  function showMark(range: PdfSentenceRange): void {
    if (!textEl) return;
    clearPdfSentenceHighlight(textEl);
    const marks = applyPdfSentenceHighlight(textEl, range);
    marks[marks.length - 1]?.scrollIntoView?.({ block: "nearest" });
    marks[0]?.scrollIntoView?.({ block: "nearest" });
  }

  async function open(): Promise<void> {
    const current = ++generation;
    try {
      const bytes = await gateway.readSource(props.book.id);
      if (disposed || current !== generation) return;
      const next = await PdfDocumentSession.open(bytes);
      if (disposed || current !== generation) {
        await next.destroy();
        return;
      }
      if (next.pageCount < 1) {
        await next.destroy();
        enterFallback();
        return;
      }
      session = next;
      await resolveRestore(next, next.pageCount);
      if (disposed || current !== generation || session !== next) return;
      setPageCount(next.pageCount);
      setPageNumber(pendingRestore?.page ?? 1);
      // The canvas now owns this PDF's saved position: closing or failing to
      // restore must never let the extracted-text reader write a v1 row.
      props.reader.claimPdfPosition();
      setMode("canvas");
      void prepareNarration(next);
    } catch {
      if (disposed || current !== generation) return;
      enterFallback();
    }
  }

  function applyPendingRestore(target: number, sentences: PdfSentenceRange[]): void {
    const pending = pendingRestore;
    if (!pending || pending.page !== target || !textEl) return;
    pendingRestore = undefined;

    if (pending.anchor) {
      try {
        const sentence = resolvePdfAnchor(pending.anchor, { page: target, sentences });
        showMark(sentence);
        activeMark = { page: target, range: sentence };
      } catch {
        setRestoreNotice(RESTORE_NOTICE);
      }
      return;
    }

    if (pending.mark) {
      const mark = pending.mark;
      const sentence = sentences.find(
        (candidate) =>
          candidate.start === mark.start &&
          candidate.end === mark.end &&
          candidate.text === mark.text,
      );
      if (sentence) {
        showMark(sentence);
        activeMark = { page: target, range: sentence };
      } else {
        setRestoreNotice(RESTORE_NOTICE);
      }
    }
  }

  async function paint(target: number): Promise<void> {
    const current = session;
    if (!current || !canvasEl || !textEl) return;
    const ticket = gate.next();
    setBusy(true);
    setRendered(false);
    setRenderError(undefined);
    const availableWidth = stageEl?.clientWidth || canvasEl.parentElement?.clientWidth || 720;
    let painted = false;
    try {
      const result = await current.renderPage(target, canvasEl, textEl, availableWidth, {
        photoLayer: photoEl,
      });
      if (disposed || !gate.isCurrent(ticket) || !result) return;
      painted = true;
      paintedWidth = availableWidth;
      paintedScrollbar = rootScrollbarWidth();
      setHasText(result.hasText);
      setRenderedPage(target);
      setPageSentences(result.sentences);
      setRendered(true);
      // A pending restore owns the first mark on this page; otherwise re-apply
      // the selection the user already had so a re-fit never loses it.
      const pendingForTarget = pendingRestore?.page === target;
      applyPendingRestore(target, result.sentences);
      if (!pendingForTarget && activeMark?.page === target) {
        if (props.narration?.owns(props.book)) showMark(activeMark.range);
        else if (textEl) applyPdfSentenceHighlight(textEl, activeMark.range);
      }
    } catch (cause) {
      if (disposed || !gate.isCurrent(ticket)) return;
      setRenderError(errorMessage(cause, "This page could not be rendered."));
    } finally {
      if (gate.isCurrent(ticket)) {
        setBusy(false);
        // A container change that arrived while the page was unrendered is
        // re-measured here once the paint lands; the settle check performs the
        // actual comparison, so a failed render cannot spin.
        if (painted && refitRequested && !disposed && mode() === "canvas") {
          refitRequested = false;
          scheduleSettledStageFit();
        }
      }
    }
  }

  function goToPage(next: number): void {
    const clamped = Math.min(pageCount(), Math.max(1, next));
    if (clamped === pageNumber()) return;
    // A different page starts without a carried-over selection.
    activeMark = undefined;
    setPageNumber(clamped);
  }

  /** Resolves the browser caret under the pointer, or undefined when unknown. */
  function caretPoint(event: MouseEvent): CaretPoint | undefined {
    const doc = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (position) return { node: position.offsetNode, offset: position.offset };
    const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
    if (range) return { node: range.startContainer, offset: range.startOffset };
    return undefined;
  }

  function selectSentence(sentence: PdfSentenceRange, index: number): void {
    if (!textEl) return;
    clearPdfSentenceHighlight(textEl);
    applyPdfSentenceHighlight(textEl, sentence);
    activeMark = { page: renderedPage(), range: sentence };
    // From here the canvas owns the row even if encoding fails, so a v1
    // checkpoint is never written over the user's explicit choice.
    props.reader.claimPdfPosition();
    setRestoreNotice(undefined);

    const page = renderedPage();
    if (page < 1 || page > pageCount()) return;
    let locator: string;
    try {
      locator = encodePdfAnchor(props.book.contentHash, page, sentence);
    } catch {
      setRestoreNotice(SELECT_NOTICE);
      return;
    }
    void props.reader.savePdfCheckpoint(locator, PDF_ANCHOR_VERSION, index);
  }

  function trackPress(event: PointerEvent): void {
    pressOrigin = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
  }

  /** One explicit click on sentence text selects it; drags and margins do not. */
  function handleClick(event: MouseEvent): void {
    const origin = pressOrigin;
    pressOrigin = undefined;
    if (!origin || Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 4) return;
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const sentences = pageSentences();
    if (!rendered() || renderedPage() !== pageNumber() || sentences.length === 0 || !textEl) return;

    const caret = caretPoint(event);
    if (!caret) return;
    const element =
      caret.node.nodeType === Node.ELEMENT_NODE
        ? (caret.node as Element)
        : caret.node.parentElement;
    const itemEl = element?.closest<HTMLElement>("[data-pdf-item]");
    if (!itemEl || !textEl.contains(itemEl)) return;

    const item = Number(itemEl.dataset.pdfItem);
    if (!Number.isSafeInteger(item)) return;
    const offset = textOffsetInItem(itemEl, caret.node, caret.offset);
    if (offset < 0) return;
    const index = findSentenceAtPoint(sentences, { item, offset });
    if (index < 0) return;
    // While the player is speaking, it owns the mark and the saved position.
    if (props.narration?.owns(props.book)) return;
    selectSentence(sentences[index], index);
    if (spoken) {
      props.narration?.chooseStart(
        pdfChunkAt(spoken.chunks, renderedPage(), sentences[index].start),
      );
    }
  }

  onMount(() => {
    void open();
  });

  createEffect(() => {
    if (mode() !== "canvas") return;
    void paint(pageNumber());
  });

  /**
   * Schedules one coalesced check of the settled stage inline width.
   *
   * A window resize is not the only way the available width changes: the
   * responsive sidebar can cross its breakpoint after the window event, so the
   * stage keeps moving while no `resize` fires. Each observation restarts a
   * single frame loop; the loop waits until the fractional stage width stops
   * changing before it re-fits, so a sidebar transition produces one paint.
   */
  function scheduleSettledStageFit(): void {
    if (disposed || mode() !== "canvas") return;
    if (settleFrame) return;
    settleWidth = -1;
    settleFrame = requestFitFrame(measureSettledStageWidth);
  }

  /** Frame step for {@link scheduleSettledStageFit}; re-arms until stable. */
  function measureSettledStageWidth(): void {
    settleFrame = 0;
    if (disposed || mode() !== "canvas") return;
    const stage = stageEl;
    if (!stage) return;
    const measured = stage.getBoundingClientRect().width;
    if (measured <= 0) return;
    if (Math.abs(measured - settleWidth) >= 0.25) {
      settleWidth = measured;
      settleFrame = requestFitFrame(measureSettledStageWidth);
      return;
    }
    settleWidth = -1;
    if (!rendered() || renderedPage() !== pageNumber()) {
      refitRequested = true;
      return;
    }
    const width = stage.clientWidth;
    if (Math.abs(width - paintedWidth) < 1) return;
    // A width move explained exactly by the root scrollbar appearing or
    // disappearing is not a container change. Re-fitting would change the page
    // height and toggle the scrollbar again, so leave the current scale.
    const scrollbar = rootScrollbarWidth();
    if (
      scrollbar !== paintedScrollbar &&
      Math.abs(width - paintedWidth + (scrollbar - paintedScrollbar)) <= 2
    ) {
      return;
    }
    void paint(pageNumber());
  }

  // Observe the stage, not the window: the settled available width can change
  // after the window event when the responsive sidebar crosses its breakpoint.
  createEffect(() => {
    if (mode() !== "canvas") return;
    if (typeof ResizeObserver === "undefined") return;
    const stage = stageEl;
    if (!stage) return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width;
      // Height-only changes come from our own canvas; they need no re-fit.
      if (typeof width === "number" && Math.abs(width - paintedWidth) < 1) return;
      scheduleSettledStageFit();
    });
    observer.observe(stage);
    onCleanup(() => {
      observer.disconnect();
      if (settleFrame) {
        cancelFitFrame(settleFrame);
        settleFrame = 0;
      }
      settleWidth = -1;
    });
  });

  onCleanup(() => {
    disposed = true;
    detachNarration?.();
    generation += 1;
    gate.cancel();
    const closing = session;
    session = undefined;
    if (closing) void closing.destroy();
  });

  return (
    <Show
      when={mode() !== "text"}
      fallback={
        <ImportedReader
          reader={props.reader}
          appearance={props.appearance}
          onClose={props.onClose}
        />
      }
    >
      <header class="topbar reader-topbar">
        <button
          type="button"
          class="text-button"
          aria-label="Back to library"
          onClick={props.onClose}
        >
          <Icon name="back" size={18} />
          <span>Library</span>
        </button>
        <span class="reader-book-title">{props.book.title}</span>
        <ViewControls appearance={props.appearance} pages />
      </header>

      <Show when={mode() === "loading"}>
        <div class="pdf-status" role="status">
          Rendering PDF…
        </div>
      </Show>

      <Show when={mode() === "canvas"}>
        <div class="pdf-content">
          <div class="pdf-stage" ref={stageEl}>
            <div class="pdf-page" classList={{ original: props.appearance.originalPages() }}>
              <canvas
                class="pdf-canvas"
                ref={canvasEl}
                aria-label={`Rendered page ${pageNumber()} of ${pageCount()}`}
              />
              <canvas class="pdf-photos" ref={photoEl} width="0" height="0" />
              <div
                class="textLayer"
                ref={textEl}
                on:pointerdown={trackPress}
                on:click={handleClick}
              />
            </div>
          </div>
          <Show when={listenPage()}>
            <p class="pdf-position-note" role="status">
              Preparing this PDF for listening… page {listenPage()} of {pageCount()}
            </p>
          </Show>
          <Show when={restoreNotice()}>
            {(message) => (
              <p class="pdf-position-note" role="status">
                {message()}
              </p>
            )}
          </Show>
          <Show when={props.reader.error()}>
            {(message) => (
              <p class="import-error" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <Show when={rendered() && !hasText()}>
            <p class="pdf-no-text" role="status">
              No selectable text on this page. It may be a scanned image.
            </p>
          </Show>
          <Show when={renderError()}>
            {(message) => (
              <div class="pdf-render-error">
                <p class="import-error" role="alert">
                  {message()}
                </p>
                <button type="button" class="text-button" onClick={() => void paint(pageNumber())}>
                  Try again
                </button>
              </div>
            )}
          </Show>
          <div class="pdf-controls">
            <button
              type="button"
              class="text-button"
              aria-label="Previous page"
              disabled={pageNumber() <= 1 || busy()}
              onClick={() => goToPage(pageNumber() - 1)}
            >
              <Icon name="previous" size={16} /> Previous page
            </button>
            <output class="pdf-page-indicator" aria-label="Page number" aria-live="polite">
              {pageNumber()} / {pageCount()}
            </output>
            <button
              type="button"
              class="text-button"
              aria-label="Next page"
              disabled={pageNumber() >= pageCount() || busy()}
              onClick={() => goToPage(pageNumber() + 1)}
            >
              Next page <Icon name="next" size={16} />
            </button>
          </div>
        </div>
      </Show>
    </Show>
  );
}
