import { onCleanup, onMount } from "solid-js";

/**
 * Broadcast that the user interacted with content the popovers cannot observe,
 * such as the book frame. Any open popover dismisses itself; nothing else changes.
 */
export const DISMISS_POPOVERS = "tale:dismiss-popovers";

/** Asks every open popover to close, from anywhere in the window. */
export function dismissPopovers(): void {
  document.dispatchEvent(new Event(DISMISS_POPOVERS));
}

/**
 * One dismissal policy for every non-modal popover: outside pointer, Escape
 * anywhere in the window, and the shared frame-interaction broadcast.
 *
 * Escape and the broadcast restore focus to the trigger, because the user is
 * returning to the keyboard path. A pointer press elsewhere keeps focus where
 * the user aimed it.
 */
export function createPopoverDismissal(options: {
  open: () => boolean;
  close: () => void;
  root: () => HTMLElement | undefined;
  trigger?: () => HTMLElement | undefined;
}): void {
  onMount(() => {
    const restore = () => options.trigger?.()?.focus();

    const pointer = (event: PointerEvent) => {
      if (!options.open()) return;
      if (event.target instanceof Node && options.root()?.contains(event.target)) return;
      options.close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !options.open()) return;
      event.preventDefault();
      event.stopPropagation();
      options.close();
      restore();
    };
    const broadcast = () => {
      if (!options.open()) return;
      options.close();
      restore();
    };

    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key);
    document.addEventListener(DISMISS_POPOVERS, broadcast);
    onCleanup(() => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key);
      document.removeEventListener(DISMISS_POPOVERS, broadcast);
    });
  });
}
