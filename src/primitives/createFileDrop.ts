import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { createSignal, onCleanup, onMount } from "solid-js";

/**
 * Tracks drag-and-drop over the Tauri window and reports the dropped
 * paths. Rust records the same drop as an import grant before this listener
 * can import it. It stays inert in the browser preview.
 */
export function createFileDrop(options: {
  onDrop: (paths: string[]) => void | Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [isDragging, setDragging] = createSignal(false);
  let stop: (() => void) | undefined;

  onMount(() => {
    if (!isTauri()) return;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragging(true);
          return;
        }
        if (event.payload.type === "drop") {
          setDragging(false);
          const { paths } = event.payload;
          if (paths.length) void options.onDrop(paths);
          return;
        }
        setDragging(false);
      })
      .then((unlisten) => {
        stop = unlisten;
      })
      .catch((error: unknown) => {
        options.onError(error);
      });
  });
  onCleanup(() => stop?.());

  return { isDragging };
}
