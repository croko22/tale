import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COVER_THUMBNAIL_EDGE,
  COVER_THUMBNAIL_MIME,
  type CoverThumbnail,
} from "../components/library/cover-thumbnail";
import { loadPdfCoverThumbnail, renderPdfFirstPageCover } from "./first-page-cover";

const { open, encodeCanvasThumbnail } = vi.hoisted(() => ({
  open: vi.fn(),
  encodeCanvasThumbnail: vi.fn(),
}));

vi.mock("./document", () => ({ PdfDocumentSession: { open } }));
vi.mock("../components/library/cover-thumbnail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/library/cover-thumbnail")>();
  return { ...actual, encodeCanvasThumbnail };
});

const book = { id: 9, contentHash: "pdf-hash" };
const source = new Uint8Array([37, 80, 68, 70, 45]);
const thumbnail: CoverThumbnail = {
  mimeType: COVER_THUMBNAIL_MIME,
  bytes: new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeSession(overrides: Record<string, unknown> = {}) {
  return {
    pageCount: 3,
    paintPageThumbnail: vi.fn(async (_page: number, canvas: HTMLCanvasElement) => {
      canvas.width = 198;
      canvas.height = 256;
      return { pageNumber: 1, width: 198, height: 256, scale: 0.32 };
    }),
    destroy: vi.fn(async () => undefined),
    ...overrides,
  };
}

function fakeDeps(overrides: Record<string, unknown> = {}) {
  return {
    readCache: vi.fn(async () => null),
    writeCache: vi.fn(async () => undefined),
    readSource: vi.fn(async () => source),
    stillCurrent: vi.fn(() => true),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  encodeCanvasThumbnail.mockResolvedValue(thumbnail);
  open.mockResolvedValue(fakeSession());
});

describe("loadPdfCoverThumbnail", () => {
  it("returns a cached WebP without reading the source or opening the renderer", async () => {
    const deps = fakeDeps({ readCache: vi.fn(async () => thumbnail) });

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBe(thumbnail);
    expect(deps.readSource).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(encodeCanvasThumbnail).not.toHaveBeenCalled();
    expect(deps.writeCache).not.toHaveBeenCalled();
  });

  it("renders only physical page one into the shared bounded encoder and writes it", async () => {
    const session = fakeSession();
    open.mockResolvedValue(session);
    const deps = fakeDeps();

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(deps.readSource).toHaveBeenCalledWith(9);
    expect(open).toHaveBeenCalledWith(source);
    expect(session.paintPageThumbnail).toHaveBeenCalledWith(
      1,
      expect.any(HTMLCanvasElement),
      COVER_THUMBNAIL_EDGE,
    );
    expect(encodeCanvasThumbnail).toHaveBeenCalledWith(expect.any(HTMLCanvasElement));
    expect(deps.writeCache).toHaveBeenCalledWith(9, "pdf-hash", thumbnail);
    expect(session.destroy).toHaveBeenCalledOnce();
    expect(result).toBe(thumbnail);
  });

  it("still renders when the cache read rejects", async () => {
    const deps = fakeDeps({ readCache: vi.fn(async () => Promise.reject(new Error("offline"))) });

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBe(thumbnail);
    expect(open).toHaveBeenCalledOnce();
    expect(deps.writeCache).toHaveBeenCalledOnce();
  });

  it("returns null without rendering when the source read fails", async () => {
    const deps = fakeDeps({ readSource: vi.fn(async () => Promise.reject(new Error("gone"))) });

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(deps.writeCache).not.toHaveBeenCalled();
  });

  it("skips source reads once the card identity changed after the cache miss", async () => {
    const deps = fakeDeps({ stillCurrent: vi.fn(() => false) });

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBeNull();
    expect(deps.readSource).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(deps.writeCache).not.toHaveBeenCalled();
  });

  it("never stores a render that finishes after the card identity changed", async () => {
    const pending = deferred<{
      pageNumber: number;
      width: number;
      height: number;
      scale: number;
    }>();
    const session = fakeSession({
      paintPageThumbnail: vi.fn(async (_page: number, canvas: HTMLCanvasElement) => {
        const painted = await pending.promise;
        canvas.width = painted.width;
        canvas.height = painted.height;
        return painted;
      }),
    });
    open.mockResolvedValue(session);
    const deps = fakeDeps({
      stillCurrent: vi
        .fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockReturnValue(false),
    });

    const resultPromise = loadPdfCoverThumbnail(book, deps);
    await vi.waitFor(() => expect(session.paintPageThumbnail).toHaveBeenCalledOnce());
    pending.resolve({ pageNumber: 1, width: 198, height: 256, scale: 0.32 });

    await expect(resultPromise).resolves.toBeNull();
    expect(deps.writeCache).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalledOnce();
  });

  it("returns null and disposes the session when rendering fails", async () => {
    const session = fakeSession({
      paintPageThumbnail: vi.fn(async () => Promise.reject(new Error("render failed"))),
    });
    open.mockResolvedValue(session);
    const deps = fakeDeps();

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBeNull();
    expect(deps.writeCache).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalledOnce();
  });

  it("returns null for a document without pages and still disposes it", async () => {
    const session = fakeSession({ pageCount: 0 });
    open.mockResolvedValue(session);
    const deps = fakeDeps();

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBeNull();
    expect(session.paintPageThumbnail).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalledOnce();
    expect(deps.writeCache).not.toHaveBeenCalled();
  });

  it("keeps the thumbnail when the best-effort cache write fails", async () => {
    const deps = fakeDeps({
      writeCache: vi.fn(async () => Promise.reject(new Error("read-only"))),
    });

    const result = await loadPdfCoverThumbnail(book, deps);

    expect(result).toBe(thumbnail);
    expect(deps.writeCache).toHaveBeenCalledOnce();
  });
});

describe("renderPdfFirstPageCover", () => {
  it("returns null without a session when the renderer cannot open the source", async () => {
    open.mockRejectedValue(new Error("not a PDF"));

    const result = await renderPdfFirstPageCover(source);

    expect(result).toBeNull();
    expect(encodeCanvasThumbnail).not.toHaveBeenCalled();
  });

  it("disposes the session when encoding returns null", async () => {
    const session = fakeSession();
    open.mockResolvedValue(session);
    encodeCanvasThumbnail.mockResolvedValue(null);

    const result = await renderPdfFirstPageCover(source);

    expect(result).toBeNull();
    expect(session.destroy).toHaveBeenCalledOnce();
  });
});
