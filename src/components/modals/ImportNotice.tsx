import { createEffect, onCleanup, Show } from "solid-js";
import type { ImportState } from "../../library";
import { Icon } from "../ui/Icon";
import { ImportProgress } from "./ImportProgress";

/** How long a finished import stays on screen when nothing went wrong. */
const DONE_DELAY = 6000;

/** Follows a background import from any screen while the dialog is closed. */
export function ImportNotice(props: { state: ImportState; onDismiss: () => void }) {
  createEffect(() => {
    const { busy, error, message } = props.state;
    if (busy || error || !message) return;
    const timer = window.setTimeout(() => props.onDismiss(), DONE_DELAY);
    onCleanup(() => window.clearTimeout(timer));
  });
  return (
    <Show when={props.state.busy || props.state.message || props.state.error}>
      <section class="import-notice" aria-label="Import">
        <div class="import-notice-body">
          <ImportProgress state={props.state} />
        </div>
        <Show when={!props.state.busy}>
          <button
            type="button"
            class="icon-button"
            aria-label="Dismiss"
            onClick={() => props.onDismiss()}
          >
            <Icon name="close" size={16} />
          </button>
        </Show>
      </section>
    </Show>
  );
}
