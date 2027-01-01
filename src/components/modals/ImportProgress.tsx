import { Show } from "solid-js";
import type { ImportState } from "../../library";

/** What an import is doing or how it ended, shared by the dialog and the notice. */
export function ImportProgress(props: { state: ImportState }) {
  return (
    <>
      <Show when={props.state.error}>
        {(error) => (
          <p class="import-error" role="alert">
            {error()}
          </p>
        )}
      </Show>
      <Show when={props.state.message}>
        {(message) => (
          <div class="import-status" role="status">
            <Show when={props.state.busy}>
              <span class="spinner" aria-hidden="true" />
            </Show>
            <span>{message()}</span>
            <Show when={props.state.progress}>
              {(progress) => (
                <progress aria-label="Books added" value={progress().done} max={progress().total} />
              )}
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}
