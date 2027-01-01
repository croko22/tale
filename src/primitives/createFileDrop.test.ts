import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";

type DropEvent = { payload: { type: string; paths?: string[] } };
const webview = vi.hoisted(() => ({ emit: undefined as ((event: unknown) => void) | undefined }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: unknown) => void) => {
      webview.emit = handler;
      return () => undefined;
    },
  }),
}));

import { createFileDrop } from "./createFileDrop";

describe("createFileDrop", () => {
  it("hands over every dropped file at once", async () => {
    const onDrop = vi.fn();
    const { drop, dispose } = createRoot((dispose) => ({
      drop: createFileDrop({ onDrop, onError: vi.fn() }),
      dispose,
    }));
    await vi.waitFor(() => expect(webview.emit).toBeDefined());
    const emit = (event: DropEvent) => webview.emit?.(event);

    emit({ payload: { type: "enter", paths: ["/b/one.epub", "/b/two.pdf"] } });
    expect(drop.isDragging()).toBe(true);
    emit({ payload: { type: "drop", paths: ["/b/one.epub", "/b/two.pdf"] } });
    expect(drop.isDragging()).toBe(false);
    expect(onDrop).toHaveBeenCalledExactlyOnceWith(["/b/one.epub", "/b/two.pdf"]);

    emit({ payload: { type: "drop", paths: [] } });
    expect(onDrop).toHaveBeenCalledTimes(1);
    dispose();
  });
});
