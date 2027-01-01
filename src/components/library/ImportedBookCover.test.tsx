import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, For } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book_Serialize } from "../../bindings";
import { ImportedBookCover } from "./ImportedBookCover";

const {
  readBookCover,
  readBookCoverCache,
  writeBookCoverCache,
  readPdfSource,
  encodeCoverThumbnail,
  encodeCanvasThumbnail,
  openPdf,
} = vi.hoisted(() => ({
  readBookCover: vi.fn(),
  readBookCoverCache: vi.fn(),
  writeBookCoverCache: vi.fn(),
  readPdfSource: vi.fn(),
  encodeCoverThumbnail: vi.fn(),
  encodeCanvasThumbnail: vi.fn(),
  openPdf: vi.fn(),
}));
vi.mock("../../bindings", () => ({
  commands: { readBookCover, readBookCoverCache, writeBookCoverCache, readPdfSource },
}));
vi.mock("./cover-thumbnail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cover-thumbnail")>();
  return { ...actual, encodeCoverThumbnail, encodeCanvasThumbnail };
});
vi.mock("../../pdf/document", () => ({ PdfDocumentSession: { open: openPdf } }));

const book: Book_Serialize = {
  id: 1,
  contentHash: "hash",
  format: "epub",
  path: "/books/a.epub",
  title: "Real novel",
  author: "An Author",
  coverPath: null,
  favorite: false,
  status: "unread",
  addedAt: 1,
  updatedAt: 1,
  deletedAt: null,
  available: true,
  progress: null,
};
const artwork = { status: "ok", data: { mimeType: "image/gif", bytes: [71, 73, 70] } };
const cachedWebp = { status: "ok", data: { mimeType: "image/webp", bytes: [82, 73, 70, 70] } };
const cachedGif = { status: "ok", data: { mimeType: "image/gif", bytes: [71, 73, 70] } };
const thumbnail = { mimeType: "image/webp", bytes: new Uint8Array([1, 2, 3]) };
const pdfSession = {
  pageCount: 3,
  paintPageThumbnail: vi.fn(async (_page: number, canvas: HTMLCanvasElement) => {
    canvas.width = 198;
    canvas.height = 256;
    return { pageNumber: 1, width: 198, height: 256, scale: 0.32 };
  }),
  destroy: vi.fn(async () => undefined),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  readBookCover.mockReset().mockResolvedValue({ status: "ok", data: null });
  readBookCoverCache.mockReset().mockResolvedValue({ status: "ok", data: null });
  writeBookCoverCache.mockReset().mockResolvedValue({ status: "ok", data: null });
  readPdfSource.mockReset().mockResolvedValue({ status: "ok", data: [37, 80, 68, 70, 45] });
  encodeCoverThumbnail.mockReset().mockResolvedValue(null);
  encodeCanvasThumbnail.mockReset().mockResolvedValue(thumbnail);
  openPdf.mockReset().mockResolvedValue(pdfSession);
  pdfSession.paintPageThumbnail.mockClear();
  pdfSession.destroy.mockClear();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:cover");
      static revokeObjectURL = vi.fn();
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("imported artwork", () => {
  it("keeps the existing fallback while loading, then displays real artwork and releases its URL", async () => {
    const pending = deferred<typeof artwork>();
    readBookCover.mockReturnValue(pending.promise);
    const view = render(() => <ImportedBookCover book={book} />);
    expect(screen.getByText("Real novel")).toBeInTheDocument();
    await waitFor(() => expect(readBookCoverCache).toHaveBeenCalledWith(1, "hash"));
    await waitFor(() => expect(readBookCover).toHaveBeenCalledWith(1));
    pending.resolve(artwork);
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(view.container.querySelector(".book-cover")).toBeInTheDocument();
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:cover");
  });

  it("displays the bounded cache before extraction and does not re-encode a hit", async () => {
    readBookCoverCache.mockResolvedValue(cachedWebp);
    const view = render(() => <ImportedBookCover book={book} />);
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    expect(readBookCover).not.toHaveBeenCalled();
    expect(encodeCoverThumbnail).not.toHaveBeenCalled();
    expect(writeBookCoverCache).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image/webp" }),
    );
  });

  it("falls back to extraction when the cache is absent and writes one WebP thumbnail", async () => {
    readBookCover.mockResolvedValue(artwork);
    encodeCoverThumbnail.mockResolvedValue(thumbnail);
    const view = render(() => <ImportedBookCover book={book} />);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    expect(encodeCoverThumbnail).toHaveBeenCalledWith(expect.any(Blob));
    await waitFor(() =>
      expect(writeBookCoverCache).toHaveBeenCalledWith(1, "hash", "image/webp", [1, 2, 3]),
    );
  });

  it.each(["rejected", "structured error"])(
    "falls back to extraction when the cache read is %s",
    async (outcome) => {
      if (outcome === "rejected") readBookCoverCache.mockRejectedValue(new Error("offline"));
      if (outcome === "structured error")
        readBookCoverCache.mockResolvedValue({
          status: "error",
          error: { kind: "notFound", message: "gone" },
        });
      readBookCover.mockResolvedValue(artwork);
      const view = render(() => <ImportedBookCover book={book} />);
      await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    },
  );

  it("ignores a non-WebP cache payload and rebuilds through extraction", async () => {
    readBookCoverCache.mockResolvedValue(cachedGif);
    readBookCover.mockResolvedValue(artwork);
    encodeCoverThumbnail.mockResolvedValue(thumbnail);
    const view = render(() => <ImportedBookCover book={book} />);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    expect(readBookCover).toHaveBeenCalledWith(1);
    expect(encodeCoverThumbnail).toHaveBeenCalledWith(expect.any(Blob));
    await waitFor(() =>
      expect(writeBookCoverCache).toHaveBeenCalledWith(1, "hash", "image/webp", [1, 2, 3]),
    );
    const types = vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => (blob as Blob).type);
    expect(types.every((type) => type !== "image/webp")).toBe(true);
  });

  it("never shows a cache response that resolves after the card switched books", async () => {
    const pendingCache = deferred<typeof cachedWebp>();
    readBookCoverCache
      .mockReturnValueOnce(pendingCache.promise)
      .mockResolvedValue({ status: "ok", data: null });
    readBookCover.mockResolvedValue(artwork);
    const [current, setCurrent] = createSignal(book);
    const view = render(() => <ImportedBookCover book={current()} />);
    await waitFor(() => expect(readBookCoverCache).toHaveBeenCalledWith(1, "hash"));
    setCurrent({ ...book, id: 2, title: "Next novel" });
    pendingCache.resolve(cachedWebp);
    await pendingCache.promise;
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    expect(readBookCover).toHaveBeenCalledWith(2);
    const types = vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => (blob as Blob).type);
    expect(types).toEqual(["image/gif"]);
  });

  it("skips cache and extraction entirely when the record is unavailable", async () => {
    render(() => <ImportedBookCover book={{ ...book, available: false }} />);
    await Promise.resolve();
    await Promise.resolve();
    expect(readBookCoverCache).not.toHaveBeenCalled();
    expect(readBookCover).not.toHaveBeenCalled();
    expect(encodeCoverThumbnail).not.toHaveBeenCalled();
    expect(writeBookCoverCache).not.toHaveBeenCalled();
  });

  it("writes each thumbnail under the identity of the book on screen", async () => {
    readBookCover.mockImplementation((id: number) =>
      Promise.resolve({
        status: "ok",
        data: { mimeType: "image/gif", bytes: id === 1 ? [1] : [2] },
      }),
    );
    encodeCoverThumbnail.mockResolvedValue(thumbnail);
    const [current, setCurrent] = createSignal(book);
    render(() => <ImportedBookCover book={current()} />);
    await waitFor(() =>
      expect(writeBookCoverCache).toHaveBeenCalledWith(1, "hash", "image/webp", [1, 2, 3]),
    );
    setCurrent({ ...book, id: 2, contentHash: "hash-b", path: "/books/b.epub" });
    await waitFor(() =>
      expect(writeBookCoverCache).toHaveBeenCalledWith(2, "hash-b", "image/webp", [1, 2, 3]),
    );
  });

  it("keeps the displayed artwork when the best-effort cache write fails", async () => {
    readBookCover.mockResolvedValue(artwork);
    encodeCoverThumbnail.mockResolvedValue(thumbnail);
    writeBookCoverCache.mockRejectedValue(new Error("read-only cache"));
    const view = render(() => <ImportedBookCover book={book} />);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    await waitFor(() => expect(writeBookCoverCache).toHaveBeenCalled());
    expect(view.container.querySelector("img")).not.toBeNull();
  });

  it("shows a cached PDF WebP without reading the source or rendering page one", async () => {
    readBookCoverCache.mockResolvedValue(cachedWebp);
    const view = render(() => <ImportedBookCover book={{ ...book, format: "pdf" }} />);

    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    expect(readBookCoverCache).toHaveBeenCalledWith(1, "hash");
    expect(readPdfSource).not.toHaveBeenCalled();
    expect(openPdf).not.toHaveBeenCalled();
    expect(readBookCover).not.toHaveBeenCalled();
    expect(encodeCoverThumbnail).not.toHaveBeenCalled();
    expect(writeBookCoverCache).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image/webp" }),
    );
  });

  it("renders and stores page one for a PDF cache miss, then shows it", async () => {
    const view = render(() => <ImportedBookCover book={{ ...book, format: "pdf" }} />);

    await waitFor(() =>
      expect(writeBookCoverCache).toHaveBeenCalledWith(1, "hash", "image/webp", [1, 2, 3]),
    );
    expect(readBookCoverCache).toHaveBeenCalledWith(1, "hash");
    expect(readPdfSource).toHaveBeenCalledWith(1);
    expect(openPdf).toHaveBeenCalledOnce();
    expect(pdfSession.paintPageThumbnail).toHaveBeenCalledWith(
      1,
      expect.any(HTMLCanvasElement),
      256,
    );
    expect(pdfSession.destroy).toHaveBeenCalledOnce();
    expect(readBookCover).not.toHaveBeenCalled();
    expect(encodeCoverThumbnail).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image/webp" }),
    );
  });

  it("falls back to embedded PDF artwork when page-one production fails", async () => {
    openPdf.mockRejectedValue(new Error("unsupported PDF"));
    readBookCover.mockResolvedValue(artwork);
    const view = render(() => <ImportedBookCover book={{ ...book, format: "pdf" }} />);

    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    expect(readPdfSource).toHaveBeenCalledWith(1);
    expect(readBookCover).toHaveBeenCalledWith(1);
    expect(writeBookCoverCache).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image/gif" }),
    );
  });

  it("never stores or shows a PDF page-one render that finishes after the card switched", async () => {
    const pending = deferred<{
      pageNumber: number;
      width: number;
      height: number;
      scale: number;
    }>();
    readPdfSource.mockImplementation((id: number) => Promise.resolve({ status: "ok", data: [id] }));
    openPdf.mockImplementation(async (bytes: number[]) => {
      if (bytes[0] !== 1) throw new Error("no first page");
      return {
        ...pdfSession,
        paintPageThumbnail: vi.fn(async (_page: number, canvas: HTMLCanvasElement) => {
          const painted = await pending.promise;
          canvas.width = painted.width;
          canvas.height = painted.height;
          return painted;
        }),
      };
    });
    readBookCover.mockResolvedValue(artwork);
    const [current, setCurrent] = createSignal({ ...book, format: "pdf" as const });
    const view = render(() => <ImportedBookCover book={current()} />);

    await vi.waitFor(() => expect(readPdfSource).toHaveBeenCalledWith(1));
    await vi.waitFor(() => expect(openPdf).toHaveBeenCalledOnce());
    setCurrent({ ...book, id: 2, contentHash: "hash-b", path: "/books/b.pdf", format: "pdf" });
    pending.resolve({ pageNumber: 1, width: 198, height: 256, scale: 0.32 });

    await vi.waitFor(() => expect(readBookCover).toHaveBeenCalledWith(2));
    expect(writeBookCoverCache).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:cover"),
    );
    const types = vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => (blob as Blob).type);
    expect(types).toEqual(["image/gif"]);
  });

  it.each(["absent", "structured error", "rejection", "synchronous failure"])(
    "retains fallback on extraction %s",
    async (outcome) => {
      if (outcome === "structured error")
        readBookCover.mockResolvedValue({
          status: "error",
          error: { kind: "notFound", message: "gone" },
        });
      if (outcome === "rejection") readBookCover.mockRejectedValue(new Error("offline"));
      if (outcome === "synchronous failure")
        readBookCover.mockImplementation(() => {
          throw new TypeError("unavailable command");
        });
      const view = render(() => <ImportedBookCover book={book} />);
      await waitFor(() => expect(readBookCover).toHaveBeenCalledOnce());
      expect(screen.getByText("Real novel")).toBeInTheDocument();
      expect(view.container.querySelector("img")).toBeNull();
    },
  );

  it("returns to fallback on browser decode errors and releases the URL", async () => {
    readBookCover.mockResolvedValue(artwork);
    const view = render(() => <ImportedBookCover book={book} />);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    const image = view.container.querySelector("img");
    if (!image) throw new Error("missing image");
    fireEvent.error(image);
    expect(screen.getByText("Real novel")).toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:cover");
    expect(view.container.querySelector("img")).toBeNull();
  });

  it("ignores stale responses after switching books or disposing", async () => {
    const first = deferred<typeof artwork>();
    const second = deferred<typeof artwork>();
    readBookCover.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const [current, setCurrent] = createSignal(book);
    const view = render(() => <ImportedBookCover book={current()} />);
    await waitFor(() => expect(readBookCover).toHaveBeenCalledWith(1));
    setCurrent({ ...book, id: 2, title: "Next novel" });
    await waitFor(() => expect(readBookCover).toHaveBeenCalledWith(2));
    first.resolve(artwork);
    await first.promise;
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    view.unmount();
    second.resolve(artwork);
    await second.promise;
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("does not write a thumbnail that finishes after the card switched books", async () => {
    const pendingThumbnail = deferred<typeof thumbnail>();
    encodeCoverThumbnail.mockReturnValueOnce(pendingThumbnail.promise).mockResolvedValue(null);
    readBookCover.mockResolvedValue(artwork);
    const [current, setCurrent] = createSignal(book);
    render(() => <ImportedBookCover book={current()} />);
    await waitFor(() => expect(encodeCoverThumbnail).toHaveBeenCalledOnce());
    setCurrent({ ...book, id: 2, title: "Next novel" });
    await waitFor(() => expect(readBookCover).toHaveBeenCalledWith(2));
    pendingThumbnail.resolve(thumbnail);
    await pendingThumbnail.promise;
    expect(writeBookCoverCache).not.toHaveBeenCalled();
  });

  it("limits concurrent requests to three and skips disposed queued jobs", async () => {
    const pending = deferred<typeof artwork>();
    readBookCover.mockReturnValue(pending.promise);
    const view = render(() => (
      <For each={[1, 2, 3, 4, 5]}>{(id) => <ImportedBookCover book={{ ...book, id }} />}</For>
    ));
    await waitFor(() => expect(readBookCover).toHaveBeenCalledTimes(3));
    view.unmount();
    pending.resolve(artwork);
    await pending.promise;
    await Promise.resolve();
    expect(readBookCover).toHaveBeenCalledTimes(3);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("starts queued work after completion without reloading on favorite changes", async () => {
    const pending = deferred<typeof artwork>();
    readBookCover
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ status: "ok", data: null });
    const [current, setCurrent] = createSignal(book);
    const view = render(() => (
      <>
        <ImportedBookCover book={current()} />
        <For each={[2, 3, 4]}>{(id) => <ImportedBookCover book={{ ...book, id }} />}</For>
      </>
    ));
    await waitFor(() => expect(readBookCover).toHaveBeenCalledWith(4));
    setCurrent({ ...book, favorite: true });
    expect(readBookCover.mock.calls.filter(([id]) => id === 1)).toHaveLength(1);
    pending.resolve(artwork);
    await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
  });

  it("ignores late image errors belonging to a previous book", async () => {
    readBookCover.mockResolvedValue(artwork);
    vi.mocked(URL.createObjectURL)
      .mockReturnValueOnce("blob:first")
      .mockReturnValueOnce("blob:second");
    const [current, setCurrent] = createSignal(book);
    const view = render(() => <ImportedBookCover book={current()} />);
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:first"),
    );
    const previous = view.container.querySelector("img");
    if (!previous) throw new Error("missing first image");
    setCurrent({ ...book, id: 2 });
    await waitFor(() =>
      expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:second"),
    );
    fireEvent.error(previous);
    expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:second");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:second");
  });
});
