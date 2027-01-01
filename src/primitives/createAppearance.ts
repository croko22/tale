import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createSignal, onCleanup, onMount } from "solid-js";
import { type Appearance_Serialize, commands, type Theme } from "../bindings";
import { errorMessage } from "../library";

export type { Theme };

/** Bounds of the interface scale, in percent; Rust refuses anything outside. */
export const MIN_SCALE = 75;
export const MAX_SCALE = 250;
const SCALE_STEP = 10;

/** Text-size drags settle for this long before they are saved. */
const SAVE_DELAY = 250;

export type Appearance = ReturnType<typeof createAppearance>;

/** Whether a key belongs to the window, wherever the focus is (even in a book frame). */
export function isWindowShortcut(event: KeyboardEvent): boolean {
  if (event.key === "F11" || event.key === "Escape") return true;
  return (event.ctrlKey || event.metaKey) && ["+", "=", "-", "_", "0"].includes(event.key);
}

/** Repeats a book frame's shortcut in the application, which cannot see frame keys. */
export function forwardShortcut(event: KeyboardEvent): void {
  if (!isWindowShortcut(event)) return;
  const { key, ctrlKey, metaKey } = event;
  const copy = new KeyboardEvent("keydown", {
    key,
    ctrlKey,
    metaKey,
    bubbles: true,
    cancelable: true,
  });
  if (!document.body.dispatchEvent(copy)) event.preventDefault();
}

/**
 * Theme, interface scale, reading preferences, and full screen.
 *
 * With `desktop`, choices are saved by Rust and the native window follows them.
 * Without it (the web shell, test harnesses) the same choices last for the session.
 */
export function createAppearance(
  options: { desktop?: boolean; theme?: Theme; onError?: (message: string) => void } = {},
) {
  const desktop = options.desktop ?? false;
  const [theme, showTheme] = createSignal<Theme>(options.theme ?? "dark");
  const [chosenScale, showChosenScale] = createSignal<number | null>(null);
  const [scale, showScale] = createSignal(100);
  const [readerFont, showReaderFont] = createSignal(18);
  const [originalPages, showOriginalPages] = createSignal(false);
  const [fullscreen, showFullscreen] = createSignal(false);

  const report = (cause: unknown, fallback: string) =>
    options.onError?.(errorMessage(cause, fallback));

  function show(saved: Appearance_Serialize) {
    showTheme(saved.theme);
    showChosenScale(saved.scale);
    showReaderFont(saved.readerFont);
    showOriginalPages(saved.originalPages);
  }

  let timer: number | undefined;
  let saving: Promise<void> = Promise.resolve();
  function write() {
    window.clearTimeout(timer);
    timer = undefined;
    const next = {
      theme: theme(),
      scale: chosenScale(),
      readerFont: readerFont(),
      originalPages: originalPages(),
    };
    saving = saving.then(async () => {
      try {
        const result = await commands.setAppearance(next);
        if (result.status === "error") throw result.error;
      } catch (cause) {
        report(cause, "Tale could not save how it looks.");
      }
    });
  }
  function save(delay = 0) {
    if (!desktop) return;
    window.clearTimeout(timer);
    if (delay) timer = window.setTimeout(write, delay);
    else write();
  }

  function setScale(percent: number | null) {
    showChosenScale(
      percent === null ? null : Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(percent))),
    );
    save();
  }
  const stepScale = (direction: 1 | -1) =>
    setScale((Math.round(scale() / SCALE_STEP) + direction) * SCALE_STEP);

  async function setFullscreen(on: boolean) {
    if (!desktop) return;
    try {
      await getCurrentWindow().setFullscreen(on);
      showFullscreen(on);
    } catch (cause) {
      report(cause, "Tale could not change full screen.");
    }
  }

  function shortcut(event: KeyboardEvent) {
    if (!desktop || event.defaultPrevented || !isWindowShortcut(event)) return;
    if (event.key === "Escape") {
      // A dialog closes first; the next Escape leaves full screen.
      if (!fullscreen() || document.querySelector("dialog[open]")) return;
      void setFullscreen(false);
    } else if (event.key === "F11") {
      if (!event.repeat) void setFullscreen(!fullscreen());
    } else if (event.key === "0") setScale(null);
    else stepScale(event.key === "-" || event.key === "_" ? -1 : 1);
    event.preventDefault();
  }

  if (desktop) {
    onMount(() => {
      const stops: (() => void)[] = [];
      let disposed = false;
      const keep = (listening: Promise<() => void>) =>
        void listening
          .then((stop) => {
            if (disposed) stop();
            else stops.push(stop);
          })
          .catch(() => undefined);

      window.addEventListener("keydown", shortcut);
      keep(listen<number>("interface-scale", ({ payload }) => showScale(payload)));
      // The desktop itself can also enter or leave full screen.
      keep(
        getCurrentWindow().onResized(() => {
          void getCurrentWindow()
            .isFullscreen()
            .then(showFullscreen)
            .catch(() => undefined);
        }),
      );
      void commands
        .interfaceScale()
        .then(showScale)
        .catch(() => undefined);
      onCleanup(() => {
        disposed = true;
        if (timer !== undefined) write();
        window.removeEventListener("keydown", shortcut);
        for (const stop of stops) stop();
      });
    });
  }

  return {
    desktop,
    theme,
    setTheme(value: Theme) {
      showTheme(value);
      save();
    },
    /** The chosen scale, or null while it follows the monitor. */
    chosenScale,
    /** The scale in use, in percent. */
    scale,
    setScale,
    stepScale,
    readerFont,
    setReaderFont(size: number) {
      showReaderFont(size);
      save(SAVE_DELAY);
    },
    originalPages,
    setOriginalPages(value: boolean) {
      showOriginalPages(value);
      save();
    },
    fullscreen,
    setFullscreen,
    /** Shows the saved choices; defaults stay when they cannot be read. */
    async load() {
      if (!desktop) return;
      try {
        const saved = await commands.appearance();
        if (saved.status === "ok") show(saved.data);
      } catch {
        // The defaults are already visible.
      }
    },
  };
}
