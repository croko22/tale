import { createSignal, For, onMount, Show } from "solid-js";
import { type NarrationController, VOLUME_LIMITS } from "../../audio/narration";
import { Icon } from "../ui/Icon";

/** Native dialog over the open book for settings that are changed once in a while. */
export function SettingsDialog(props: { narration: NarrationController; onClose: () => void }) {
  let dialog: HTMLDialogElement | undefined;
  const [failed, setFailed] = createSignal(false);
  onMount(() => {
    if (dialog?.showModal) dialog.showModal();
    else dialog?.setAttribute("open", "");
  });
  /** Closes natively first, which gives the focus back to where it was. */
  function close() {
    if (dialog?.close) dialog.close();
    else props.onClose();
  }
  async function choose(limit: number) {
    setFailed(false);
    setFailed(!(await props.narration.setVolumeLimit(limit)));
  }
  return (
    <dialog
      ref={dialog}
      class="settings-dialog"
      aria-labelledby="settings-title"
      onClose={() => props.onClose()}
    >
      <button type="button" class="icon-button dialog-close" aria-label="Close" onClick={close}>
        <Icon name="close" />
      </button>
      <h2 id="settings-title">Settings</h2>
      <h3>Sound</h3>
      <fieldset class="settings-choice" aria-describedby="volume-limit-help">
        <legend>Maximum volume</legend>
        <div class="settings-choice-options">
          <For each={VOLUME_LIMITS}>
            {(limit) => (
              <label class="check-field">
                <input
                  type="radio"
                  name="volume-limit"
                  checked={props.narration.volumeLimit() === limit}
                  onChange={() => void choose(limit)}
                />
                {limit * 100}%
              </label>
            )}
          </For>
        </div>
        <p id="volume-limit-help">
          Lets the player's volume go past 100%. High volume can damage your hearing, especially
          with headphones.
        </p>
      </fieldset>
      <Show when={failed()}>
        <p class="import-error" role="alert">
          {props.narration.error()}
        </p>
      </Show>
    </dialog>
  );
}
