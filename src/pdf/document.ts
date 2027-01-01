import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  PDFWorker,
  RenderTask,
  TextLayer,
} from "pdfjs-dist";
import { boundedOutputScale, computeRenderScale } from "./bounds";
import type { PdfPageRun } from "./legacy-position";
import { isDeepCanvas } from "./page-tone";
import { type Picture, paintPhotos, photosOf, picturesOf, placeImages } from "./photos";
import { pdfJsResourceOptions } from "./resources";
import { type PdfPageSource, pdfPageSentences, pdfPageSource } from "./sentence-map";
import { softMaskOptions } from "./soft-masks";
import type { PdfSentenceRange } from "./text-runs";

/** The PDF.js module namespace, loaded lazily so non-browser hosts stay light. */
type PdfJsModule = typeof import("pdfjs-dist");

/** Result of painting one page into a canvas plus its selectable text layer. */
export type PdfPageRender = {
  pageNumber: number;
  /** CSS width of the painted page, in pixels. */
  width: number;
  /** CSS height of the painted page, in pixels. */
  height: number;
  /** Layout scale applied to the PDF page. */
  scale: number;
  /** Backing-store scaling used for the canvas. */
  outputScale: number;
  /** True when the page exposes at least one non-blank text run. */
  hasText: boolean;
  /** Sentences mapped from PDF.js text items, before zoom or CSS layout. */
  sentences: PdfSentenceRange[];
  /** Text of the page, in the offsets the sentences use. */
  source: PdfPageSource;
};

export type OpenPdfOptions = {
  /** Test seam for the packaged worker; defaults to the Vite module worker. */
  workerFactory?: () => Worker;
  /** Test seam for the device pixel ratio. */
  devicePixelRatio?: number;
};

/** Result of painting one page into a bounded canvas without a text layer. */
export type PdfThumbnailPaint = {
  pageNumber: number;
  /** Backing-store width of the painted thumbnail, in pixels. */
  width: number;
  /** Backing-store height of the painted thumbnail, in pixels. */
  height: number;
  /** Layout scale applied to the PDF page. */
  scale: number;
};

const PDF_SIGNATURE = "%PDF-";

/**
 * True when the host exposes the browser primitives PDF.js needs to paint and
 * run its worker. This lets a non-browser environment fall back to extracted
 * text instead of failing on module load.
 */
export function supportsPdfRendering(scope: unknown = globalThis): boolean {
  const target = scope as {
    DOMMatrix?: unknown;
    HTMLCanvasElement?: unknown;
    Worker?: unknown;
  };
  return (
    typeof target.DOMMatrix === "function" &&
    typeof target.HTMLCanvasElement === "function" &&
    typeof target.Worker === "function"
  );
}

/** True when the bytes begin with the PDF signature. */
function hasPdfSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PDF_SIGNATURE.length) return false;
  for (let index = 0; index < PDF_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PDF_SIGNATURE.charCodeAt(index)) return false;
  }
  return true;
}

/** Returns true when an error is PDF.js reporting a cancelled render. */
function isCancellation(error: unknown): boolean {
  if (error && typeof error === "object") {
    const { name } = error as { name?: unknown };
    return name === "RenderingCancelledException" || name === "AbortException";
  }
  return false;
}

function toBytes(source: number[] | Uint8Array | ArrayBuffer): Uint8Array {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  return Uint8Array.from(source);
}

/**
 * Keeps only the real text items of one page, in extraction order.
 *
 * The selectable text layer creates one span per text item, so this same
 * filtered list is the only correct index space for `data-pdf-item` and
 * `pdfPageSentences`; marked-content entries have no text and no span.
 */
function textRunsOf(content: Awaited<ReturnType<PDFPageProxy["getTextContent"]>>): PdfPageRun[] {
  const runs: PdfPageRun[] = [];
  for (const item of content.items) {
    if (!("str" in item)) continue;
    const { str, hasEOL, transform, width } = item;
    runs.push({ str, hasEOL, transform, width });
  }
  return runs;
}

/**
 * A single-document PDF.js render session.
 *
 * It owns the packaged worker, paints one visible page at a time with a bounded
 * canvas, builds the selectable text layer from PDF.js geometry, and cancels
 * in-flight work on navigation or teardown. It never fetches remote assets,
 * never enables `eval`, and disables annotation rendering so publisher links
 * and actions are not exposed.
 */
export class PdfDocumentSession {
  readonly pageCount: number;
  private readonly pdfjs: PdfJsModule;
  private readonly document: PDFDocumentProxy;
  private readonly loadingTask: PDFDocumentLoadingTask;
  private readonly worker: Worker;
  private readonly pdfWorker: PDFWorker;
  /** Pages already dark or strongly coloured, which the dark theme must not invert. */
  private readonly deepPages = new Set<number>();
  /** The pictures of the pages painted so far. */
  private readonly pictures = new Map<number, Promise<Picture[]>>();
  /** Page whose photos are on the photo layer. */
  private photoPage = 0;
  private active: {
    cancelled: boolean;
    renderTask?: RenderTask;
    textLayer?: TextLayer;
  } | null = null;
  private destroyed = false;

  private constructor(
    pdfjs: PdfJsModule,
    document: PDFDocumentProxy,
    loadingTask: PDFDocumentLoadingTask,
    worker: Worker,
    pdfWorker: PDFWorker,
  ) {
    this.pdfjs = pdfjs;
    this.document = document;
    this.loadingTask = loadingTask;
    this.worker = worker;
    this.pdfWorker = pdfWorker;
    this.pageCount = document.numPages;
  }

  /** Loads PDF bytes into a worker-backed document, or throws on failure. */
  static async open(
    source: number[] | Uint8Array | ArrayBuffer,
    options: OpenPdfOptions = {},
  ): Promise<PdfDocumentSession> {
    if (!supportsPdfRendering()) {
      throw new Error("PDF rendering is unavailable in this environment.");
    }
    const bytes = toBytes(source);
    if (!hasPdfSignature(bytes)) {
      throw new Error("The stored file is not a PDF document.");
    }

    let worker: Worker | undefined;
    let pdfWorker: PDFWorker | undefined;
    try {
      const pdfjs = await import("pdfjs-dist");
      worker = options.workerFactory
        ? options.workerFactory()
        : (await import("./worker")).createPdfWorker();
      // Each session owns its worker instead of the process-wide port, so a
      // reader never waits for the library covers still being drawn.
      pdfWorker = pdfjs.PDFWorker.create({ port: worker });
      const loadingTask = pdfjs.getDocument({
        data: bytes,
        worker: pdfWorker,
        // Serve only the packaged, versioned, same-origin auxiliary files.
        // That covers CMaps, standard fonts, ICC data and image decoder
        // resources without a CDN, an arbitrary path, or a network fallback.
        ...pdfJsResourceOptions(),
        ...softMaskOptions(),
        // Keep the renderer offline and deterministic: no eval, no remote
        // assets, and no worker fetch fallbacks. WASM stays off because the
        // production CSP has no `wasm-unsafe-eval`.
        //
        // Codec limits under this configuration:
        // - JBIG2 and CCITT images use PDF.js's JS decoders.
        // - JPEG 2000 uses the packaged `wasm/openjpeg_nowasm_fallback.js`.
        // - `useWorkerFetch: false` keeps the qcms WASM ICC engine off, so
        //   CMYK/ICC color spaces use PDF.js's non-ICC fallback and may render
        //   with approximate colors.
        // - The shipped `wasm/` decoders stay dormant until a future CSP
        //   explicitly allows WASM; enabling them is a separate decision.
        isEvalSupported: false,
        useWasm: false,
        useWorkerFetch: false,
        isOffscreenCanvasSupported: true,
        useSystemFonts: true,
        disableFontFace: false,
        disableAutoFetch: true,
        disableStream: true,
        stopAtErrors: false,
      });
      const document = await loadingTask.promise;
      return new PdfDocumentSession(pdfjs, document, loadingTask, worker, pdfWorker);
    } catch (cause) {
      pdfWorker?.destroy();
      worker?.terminate();
      throw cause;
    }
  }

  /** Cancels any in-flight page render or text-layer build. */
  cancelRender(): void {
    const active = this.active;
    if (!active) return;
    active.cancelled = true;
    active.renderTask?.cancel();
    active.textLayer?.cancel();
    this.active = null;
  }

  /**
   * Reads one page's PDF.js text items without painting it. Legacy v1 positions
   * are validated against these runs before any page is shown or saved.
   */
  async pageRuns(pageNumber: number): Promise<PdfPageRun[]> {
    if (this.destroyed) throw new Error("The PDF document is closed.");
    const page = await this.document.getPage(pageNumber);
    const content = await page.getTextContent();
    if (this.destroyed) throw new Error("The PDF document is closed.");
    return textRunsOf(content);
  }

  /** Finds the pictures of a page once; a page that cannot be read has none. */
  private picturesOf(pageNumber: number, page: PDFPageProxy): Promise<Picture[]> {
    const known = this.pictures.get(pageNumber);
    if (known) return known;
    // PDF.js keeps the images several pages use under ids with this prefix.
    const isShared = (id: string) => id.startsWith("g_");
    const found = page
      .getOperatorList({ annotationMode: this.pdfjs.AnnotationMode.DISABLE })
      .then((list) => placeImages(list, this.pdfjs.OPS, page.getViewport({ scale: 1 })))
      .then((images) =>
        picturesOf(images, (id) => (isShared(id) ? page.commonObjs : page.objs), isShared),
      )
      .catch(() => []);
    this.pictures.set(pageNumber, found);
    return found;
  }

  /**
   * Paints one page (1-based) into `canvas` and rebuilds `textContainer` as the
   * selectable layer. The page's photos are repeated on `options.photoLayer`, where
   * a theme that inverts the page cannot reach them. Returns null when cancelled.
   */
  async renderPage(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    textContainer: HTMLElement,
    availableWidth: number,
    options: { devicePixelRatio?: number; photoLayer?: HTMLCanvasElement } = {},
  ): Promise<PdfPageRender | null> {
    if (this.destroyed) throw new Error("The PDF document is closed.");
    this.cancelRender();
    const active: NonNullable<PdfDocumentSession["active"]> = { cancelled: false };
    this.active = active;

    const page = await this.document.getPage(pageNumber);
    if (active.cancelled) return null;

    try {
      const base = page.getViewport({ scale: 1 });
      const scale = computeRenderScale(availableWidth, base.width);
      const viewport = page.getViewport({ scale });
      const ratio = options.devicePixelRatio ?? globalThis.devicePixelRatio ?? 1;
      const outputScale = boundedOutputScale(ratio, viewport.width, viewport.height);

      canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
      canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
      const painted = {
        canvas,
        width: viewport.width * outputScale,
        height: viewport.height * outputScale,
      };
      // A page seen before keeps its tone while it is painted again.
      canvas.classList.toggle("deep", this.deepPages.has(pageNumber));
      if (options.photoLayer && this.photoPage !== pageNumber) {
        paintPhotos(painted, options.photoLayer, []);
        // Until its photos are found, the dark theme would show them as negatives.
        canvas.classList.add("unsorted");
      }
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;

      const context = canvas.getContext("2d");
      if (!context) throw new Error("The page canvas has no 2D context.");
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);

      const transform: [number, number, number, number, number, number] | undefined =
        outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0];
      const renderTask = page.render({
        canvas: null,
        canvasContext: context,
        viewport,
        transform,
        intent: "display",
        // Do not paint annotations, so link/action overlays are never exposed.
        annotationMode: this.pdfjs.AnnotationMode.DISABLE,
      });
      active.renderTask = renderTask;
      const pictures = options.photoLayer ? this.picturesOf(pageNumber, page) : [];
      await renderTask.promise;
      if (active.cancelled) return null;
      const photos = photosOf(painted, await pictures);
      if (active.cancelled) return null;
      if (options.photoLayer) {
        paintPhotos(painted, options.photoLayer, photos);
        this.photoPage = pageNumber;
      }
      const photoBoxes = photos.map(({ box }) => box);
      if (isDeepCanvas(canvas, photoBoxes)) this.deepPages.add(pageNumber);
      canvas.classList.toggle("deep", this.deepPages.has(pageNumber));
      canvas.classList.remove("unsorted");

      const textContent = await page.getTextContent();
      if (active.cancelled) return null;

      textContainer.replaceChildren();
      // PDF.js sizes the text layer in raw page units, including the PDF UserUnit.
      textContainer.style.setProperty(
        "--total-scale-factor",
        String(viewport.scale * viewport.userUnit),
      );
      const textLayer = new this.pdfjs.TextLayer({
        textContentSource: textContent,
        container: textContainer,
        viewport,
      });
      active.textLayer = textLayer;
      await textLayer.render();
      if (active.cancelled) return null;

      const hasText = textLayer.textContentItemsStr.some((item) => item.trim().length > 0);
      const runs = textRunsOf(textContent);
      const sentences = pdfPageSentences(runs);
      for (const [index, div] of textLayer.textDivs.entries()) {
        if (div.isConnected) div.dataset.pdfItem = String(index);
      }
      this.active = null;
      return {
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        scale,
        outputScale,
        hasText,
        sentences,
        source: pdfPageSource(runs),
      };
    } catch (cause) {
      if (active.cancelled || isCancellation(cause)) return null;
      if (this.active === active) this.active = null;
      canvas.classList.remove("unsorted");
      throw cause;
    }
  }

  /**
   * Paints one page into an existing canvas at a bounded longest edge.
   *
   * Unlike {@link renderPage}, this sizes the viewport before touching the
   * canvas, never builds a text layer and never returns sentences: it is the
   * cheap first-page path used by cover thumbnails. The page proxy is released
   * as soon as the pixels are painted.
   */
  async paintPageThumbnail(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    maxEdge: number,
  ): Promise<PdfThumbnailPaint | null> {
    if (this.destroyed) throw new Error("The PDF document is closed.");
    if (!Number.isFinite(maxEdge) || maxEdge <= 0) {
      throw new Error("The thumbnail edge bound must be a positive number.");
    }
    const page = await this.document.getPage(pageNumber);
    try {
      const base = page.getViewport({ scale: 1 });
      const longest = Math.max(base.width, base.height);
      if (!(longest > 0)) return null;
      const scale = Math.min(1, maxEdge / longest);
      const viewport = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));

      const context = canvas.getContext("2d");
      if (!context) throw new Error("The thumbnail canvas has no 2D context.");
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvas: null,
        canvasContext: context,
        viewport,
        intent: "display",
        // Never paint link/action annotations into a cover thumbnail.
        annotationMode: this.pdfjs.AnnotationMode.DISABLE,
      }).promise;
      if (this.destroyed) throw new Error("The PDF document is closed.");
      return { pageNumber, width: canvas.width, height: canvas.height, scale };
    } finally {
      try {
        page.cleanup();
      } catch {
        // A page torn down with the document has nothing left to release.
      }
    }
  }

  /** Releases the document and terminates the packaged worker. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelRender();
    try {
      await this.loadingTask.destroy();
    } finally {
      this.pdfWorker.destroy();
      this.worker.terminate();
    }
  }
}
