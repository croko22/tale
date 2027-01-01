import PdfWorker from "pdfjs-dist/build/pdf.worker.mjs?worker";

/**
 * Creates the PDF.js worker as a same-origin, packaged module worker.
 *
 * Vite bundles the dependency worker into an asset served from the app origin,
 * so no remote script, blob worker, or CDN is involved and the existing
 * `script-src 'self'` policy stays unchanged.
 */
export function createPdfWorker(): Worker {
  return new PdfWorker();
}
