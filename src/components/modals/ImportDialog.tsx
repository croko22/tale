import { onMount, Show } from "solid-js";
import type { ImportState } from "../../library";
import { Icon } from "../ui/Icon";
import { ImportProgress } from "./ImportProgress";

/** Native dialog for picking or dropping books and folders. */
export function ImportDialog(props: {
  state: ImportState;
  desktop: boolean;
  /** Books are being dragged over the window. */
  dragging: boolean;
  onChooseFiles: () => void;
  onChooseFolder: () => void;
  onClose: () => void;
}) {
  let dialog: HTMLDialogElement | undefined;
  onMount(() => {
    if (dialog?.showModal) dialog.showModal();
    else dialog?.setAttribute("open", "");
  });
  return (
    <dialog
      ref={dialog}
      class="import-dialog"
      aria-labelledby="import-title"
      onCancel={props.onClose}
      onClose={() => props.onClose()}
    >
      <button
        type="button"
        class="icon-button dialog-close"
        aria-label="Close"
        onClick={props.onClose}
      >
        <Icon name="close" />
      </button>
      <h2 id="import-title">Add books</h2>
      <p>Adding a book you already have keeps its place and status.</p>
      <Show when={!props.desktop}>
        <div class="connection-note">
          <Icon name="info" />
          <span>
            Import needs the desktop app. Run <code>just dev</code> to use the file picker and local
            library. The browser preview can still open the bundled samples.
          </span>
        </div>
      </Show>
      <div class="drop-zone" classList={{ dragging: props.dragging }}>
        <span class="drop-zone-icon">
          <Icon name="book" size={28} />
        </span>
        <strong>{props.dragging ? "Drop to add" : "Drop books or folders here"}</strong>
        <span>EPUB and PDF. A folder adds every book inside it.</span>
        <div class="drop-zone-actions">
          <button
            type="button"
            class="primary-button"
            disabled={!props.desktop}
            onClick={() => props.onChooseFiles()}
          >
            <Icon name="plus" size={18} /> Choose files
          </button>
          <button
            type="button"
            class="text-button"
            disabled={!props.desktop}
            onClick={() => props.onChooseFolder()}
          >
            <Icon name="folder" size={18} /> Choose a folder
          </button>
        </div>
      </div>
      <ImportProgress state={props.state} />
      <div class="import-actions">
        <button type="button" class="text-button" onClick={props.onClose}>
          {props.state.busy ? "Continue in the background" : props.state.message ? "Done" : "Close"}
        </button>
      </div>
    </dialog>
  );
}
