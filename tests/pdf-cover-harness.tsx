import type { CoverThumbnail } from "../src/components/library/cover-thumbnail";
import { PdfDocumentSession } from "../src/pdf/document";
import { loadPdfCoverThumbnail } from "../src/pdf/first-page-cover";

/**
 * Exercises the real PDF first-page cover producer in a browser.
 *
 * The cache, source transport and identity checks are injected exactly as the
 * library card wires them, but the renderer and encoder are the production
 * PDF.js and WebP implementations. The fixture has three differently colored
 * pages and no embedded /Thumb image, so the resulting pixels prove that only
 * physical page one was painted.
 */

const HASH = "7f2c0c2d1f0e9a4b6c8d2e4f6a8b0c1d2e4f6a8b0c1d2e4f6a8b0c1d2e4f6a8b";

type WriteRecord = {
  id: number;
  contentHash: string;
  mimeType: string;
  size: number;
  bytes: number[];
};

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") ?? "produce";
const events = { cacheReads: 0, sourceReads: 0, opens: 0, writes: [] as WriteRecord[] };
let identityChecks = 0;

const stillCurrent = (): boolean => {
  identityChecks += 1;
  if (mode === "stale-before") return false;
  if (mode === "stale-before-render" && identityChecks === 2) return false;
  if (mode === "stale-after-render" && identityChecks === 3) return false;
  return true;
};

async function encodeCachedWebp(): Promise<CoverThumbnail> {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The cache probe canvas has no 2D context");
  context.fillStyle = "#cc2222";
  context.fillRect(0, 0, 1, 1);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.8),
  );
  if (blob?.type !== "image/webp") {
    throw new Error("This browser cannot encode WebP");
  }
  return { mimeType: "image/webp", bytes: new Uint8Array(await blob.arrayBuffer()) };
}

const readCache = async (): Promise<CoverThumbnail | null> => {
  events.cacheReads += 1;
  return mode === "hit" ? encodeCachedWebp() : null;
};

const writeCache = async (
  id: number,
  contentHash: string,
  thumbnail: CoverThumbnail,
): Promise<void> => {
  events.writes.push({
    id,
    contentHash,
    mimeType: thumbnail.mimeType,
    size: thumbnail.bytes.byteLength,
    bytes: Array.from(thumbnail.bytes),
  });
};

const readSource = async (id: number): Promise<number[]> => {
  events.sourceReads += 1;
  if (mode === "failure") throw new Error("The stored PDF cannot be read");
  const response = await fetch(`/cover-fixture.pdf?id=${id}`);
  if (!response.ok) throw new Error("The cover fixture is unavailable");
  return Array.from(new Uint8Array(await response.arrayBuffer()));
};

const openSession = async (source: number[] | Uint8Array | ArrayBuffer) => {
  events.opens += 1;
  return PdfDocumentSession.open(source);
};

type Pixel = [number, number, number];
type Summary = {
  mode: string;
  mimeType: string | null;
  bytes: number[] | null;
  width: number | null;
  height: number | null;
  pixel: Pixel | null;
  signature: { riff: string; webp: string } | null;
  events: typeof events;
  identityChecks: number;
};

async function describeThumbnail(result: CoverThumbnail | null): Promise<Summary> {
  const summary: Summary = {
    mode,
    mimeType: null,
    bytes: null,
    width: null,
    height: null,
    pixel: null,
    signature: null,
    events,
    identityChecks,
  };
  if (!result) return summary;
  const bytes = result.bytes;
  const bitmap = await createImageBitmap(new Blob([bytes], { type: result.mimeType }));
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The review canvas has no 2D context");
  context.drawImage(bitmap, 0, 0);
  const sample = context.getImageData(
    Math.max(0, Math.floor(bitmap.width * 0.05)),
    Math.max(0, Math.floor(bitmap.height * 0.9)),
    8,
    8,
  ).data;
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let index = 0; index < sample.length; index += 4) {
    red += sample[index];
    green += sample[index + 1];
    blue += sample[index + 2];
  }
  const count = sample.length / 4;
  bitmap.close();
  return {
    ...summary,
    mimeType: result.mimeType,
    bytes: Array.from(bytes),
    width: canvas.width,
    height: canvas.height,
    pixel: [Math.round(red / count), Math.round(green / count), Math.round(blue / count)],
    signature: {
      riff: String.fromCharCode(...bytes.slice(0, 4)),
      webp: String.fromCharCode(...bytes.slice(8, 12)),
    },
    identityChecks,
  };
}

function produce(id: number, contentHash: string): Promise<CoverThumbnail | null> {
  return loadPdfCoverThumbnail(
    { id, contentHash },
    { readCache, writeCache, readSource, stillCurrent, openSession },
  );
}

if (mode === "concurrent") {
  const results = await Promise.all([produce(7, HASH), produce(8, `${HASH.slice(0, -1)}c`)]);
  const summaries = await Promise.all(results.map(describeThumbnail));
  Object.assign(window, {
    pdfCoverHarness: { done: true, summary: summaries[0], results: summaries },
  });
} else {
  const summary = await describeThumbnail(await produce(7, HASH));
  Object.assign(window, { pdfCoverHarness: { done: true, summary } });
}
