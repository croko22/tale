import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COVER_THUMBNAIL_EDGE,
  COVER_THUMBNAIL_MAX_BYTES,
  COVER_THUMBNAIL_MIME,
  canEncodeCoverThumbnails,
  encodeCanvasThumbnail,
  encodeCoverThumbnail,
  thumbnailSize,
} from "./cover-thumbnail";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type CanvasRecord = {
  blob: Blob | null;
  type?: string;
  quality?: number;
  draw?: unknown[];
  width?: number;
  height?: number;
};

function stubCanvas(record: CanvasRecord) {
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag !== "canvas") throw new Error(`unexpected element ${tag}`);
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        imageSmoothingEnabled: false,
        imageSmoothingQuality: "low",
        drawImage: (...args: unknown[]) => {
          record.draw = args;
          record.width = canvas.width;
          record.height = canvas.height;
        },
      }),
      toBlob: (callback: (blob: Blob | null) => void, type?: string, quality?: number) => {
        record.type = type;
        record.quality = quality;
        callback(record.blob);
      },
    };
    return canvas as unknown as HTMLCanvasElement;
  }) as typeof document.createElement);
}

function stubBitmap(width: number, height: number) {
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width, height, close }));
  return close;
}

describe("thumbnailSize", () => {
  it("bounds the longest edge while preserving the aspect ratio", () => {
    expect(thumbnailSize(1024, 768)).toEqual({ width: 256, height: 192 });
    expect(thumbnailSize(300, 600)).toEqual({ width: 128, height: 256 });
    expect(thumbnailSize(100, 50)).toEqual({ width: 100, height: 50 });
    expect(thumbnailSize(1, 1)).toEqual({ width: 1, height: 1 });
  });

  it("never collapses a thin edge to zero", () => {
    expect(thumbnailSize(1000, 1)).toEqual({ width: 256, height: 1 });
    expect(thumbnailSize(1, 1000)).toEqual({ width: 1, height: 256 });
  });

  it("rejects non-positive source dimensions", () => {
    expect(thumbnailSize(0, 10)).toEqual({ width: 0, height: 0 });
    expect(thumbnailSize(10, -1)).toEqual({ width: 0, height: 0 });
  });
});

function fakeCanvasSource(width: number, height: number, blob: Blob | null) {
  const toBlob = vi.fn((callback: (result: Blob | null) => void) => callback(blob));
  return { canvas: { width, height, toBlob } as unknown as HTMLCanvasElement, toBlob };
}

describe("encodeCanvasThumbnail", () => {
  it("encodes an already-bounded canvas through the shared WebP contract", async () => {
    const { canvas, toBlob } = fakeCanvasSource(
      198,
      256,
      new Blob([new Uint8Array([82, 73, 70, 70])], { type: "image/webp" }),
    );

    const result = await encodeCanvasThumbnail(canvas);

    expect(result).toEqual({
      mimeType: COVER_THUMBNAIL_MIME,
      bytes: new Uint8Array([82, 73, 70, 70]),
    });
    expect(toBlob).toHaveBeenCalledWith(
      expect.any(Function),
      COVER_THUMBNAIL_MIME,
      expect.any(Number),
    );
  });

  it("refuses a canvas larger than the cache bound before encoding", async () => {
    const { canvas, toBlob } = fakeCanvasSource(
      COVER_THUMBNAIL_EDGE + 1,
      256,
      new Blob([new Uint8Array([1])], { type: "image/webp" }),
    );

    await expect(encodeCanvasThumbnail(canvas)).resolves.toBeNull();
    expect(toBlob).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", new Blob([], { type: "image/webp" })],
    ["mistyped", new Blob([new Uint8Array([1])], { type: "image/png" })],
    [
      "oversized",
      new Blob([new Uint8Array(COVER_THUMBNAIL_MAX_BYTES + 1)], { type: "image/webp" }),
    ],
    ["missing", null],
  ])("rejects a %s encoded payload", async (_label, blob) => {
    const { canvas } = fakeCanvasSource(198, 256, blob);

    await expect(encodeCanvasThumbnail(canvas)).resolves.toBeNull();
  });
});

describe("encodeCoverThumbnail", () => {
  it("reports no encoder when the runtime cannot decode bitmaps", () => {
    vi.stubGlobal("createImageBitmap", undefined);
    expect(canEncodeCoverThumbnails()).toBe(false);
  });

  it("returns null instead of touching a canvas when decoding is unavailable", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const result = await encodeCoverThumbnail(
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
    );
    expect(result).toBeNull();
  });

  const hasEncoder = typeof createImageBitmap === "function" && typeof document !== "undefined";

  // jsdom has no bitmap decoder, so this functional check runs in a real
  // canvas runtime (Chromium/WebKitGTK) and is skipped there only when the
  // platform genuinely cannot encode WebP.
  it.skipIf(!hasEncoder)("resizes and encodes a real bounded lossy WebP", async () => {
    const source = document.createElement("canvas");
    source.width = 1024;
    source.height = 768;
    const context = source.getContext("2d");
    if (!context) throw new Error("missing source context");
    context.fillStyle = "#3366cc";
    context.fillRect(0, 0, source.width, source.height);
    const blob = await new Promise<Blob | null>((resolve) => source.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("missing source blob");

    const thumbnail = await encodeCoverThumbnail(blob);
    expect(thumbnail).not.toBeNull();
    if (!thumbnail) return;
    expect(thumbnail.mimeType).toBe(COVER_THUMBNAIL_MIME);
    expect(thumbnail.bytes.byteLength).toBeGreaterThan(0);
    expect(thumbnail.bytes.byteLength).toBeLessThanOrEqual(COVER_THUMBNAIL_MAX_BYTES);
    expect(String.fromCharCode(...thumbnail.bytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...thumbnail.bytes.slice(8, 12))).toBe("WEBP");
    const view = new DataView(
      thumbnail.bytes.buffer,
      thumbnail.bytes.byteOffset,
      thumbnail.bytes.byteLength,
    );
    const chunk = String.fromCharCode(...thumbnail.bytes.slice(12, 16));
    const width =
      chunk === "VP8X"
        ? 1 + (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16))
        : 0;
    expect(width).toBeLessThanOrEqual(COVER_THUMBNAIL_EDGE);
  });

  it("draws at the bounded canvas size and requests lossy WebP", async () => {
    const close = stubBitmap(1024, 768);
    const record: CanvasRecord = {
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }),
    };
    stubCanvas(record);

    const result = await encodeCoverThumbnail(
      new Blob([new Uint8Array([9])], { type: "image/png" }),
    );
    expect(result).not.toBeNull();
    expect(result?.mimeType).toBe(COVER_THUMBNAIL_MIME);
    expect(result?.bytes.byteLength).toBe(3);
    expect(record.type).toBe("image/webp");
    expect(record.quality).toBeGreaterThan(0);
    expect(record.quality).toBeLessThanOrEqual(1);
    expect(record.width).toBe(COVER_THUMBNAIL_EDGE);
    expect(record.height).toBe(192);
    expect(record.draw?.slice(1)).toEqual([0, 0, 256, 192]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects an encoded payload over the cache byte cap", async () => {
    stubBitmap(1024, 768);
    stubCanvas({
      blob: new Blob([new Uint8Array(COVER_THUMBNAIL_MAX_BYTES + 1)], { type: "image/webp" }),
    });
    await expect(
      encodeCoverThumbnail(new Blob([new Uint8Array([9])], { type: "image/png" })),
    ).resolves.toBeNull();
  });

  it("rejects an encoder that silently returns a non-WebP MIME", async () => {
    stubBitmap(1024, 768);
    stubCanvas({ blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) });
    await expect(
      encodeCoverThumbnail(new Blob([new Uint8Array([9])], { type: "image/png" })),
    ).resolves.toBeNull();
  });

  it("returns null for undecodable or zero-size sources", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("decode failed")));
    await expect(
      encodeCoverThumbnail(new Blob([new Uint8Array([9])], { type: "image/png" })),
    ).resolves.toBeNull();

    vi.mocked(globalThis.createImageBitmap).mockResolvedValue({
      width: 0,
      height: 0,
      close: vi.fn(),
    } as unknown as ImageBitmap);
    await expect(
      encodeCoverThumbnail(new Blob([new Uint8Array([9])], { type: "image/png" })),
    ).resolves.toBeNull();
  });
});
