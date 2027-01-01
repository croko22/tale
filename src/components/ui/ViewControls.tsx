import { createSignal, createUniqueId, Show } from "solid-js";
import { type Appearance, MAX_SCALE, MIN_SCALE } from "../../primitives/createAppearance";
import { Icon } from "./Icon";
import { createPopoverDismissal } from "./popover";
import { ThemeSwitch } from "./ThemeSwitch";

/**
 * Appearance menu and full-screen button, at the end of every top bar.
 *
 * Each view adds only the reading options it can honour: an EPUB its text size,
 * a PDF its page colours.
 */
export function ViewControls(props: {
  appearance: Appearance;
  /** Shows the text-size option. */
  text?: { disabled: boolean };
  /** Shows the page-colour option. */
  pages?: boolean;
  themeDisabled?: boolean;
}) {
  const look = props.appearance;
  const [open, setOpen] = createSignal(false);
  const id = createUniqueId();
  let root: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;
  let size: HTMLInputElement | undefined;

  function toggle() {
    setOpen(!open());
    if (open()) (props.text && !props.text.disabled ? size : panel)?.focus();
  }

  createPopoverDismissal({
    open,
    close: () => setOpen(false),
    root: () => root,
    trigger: () => trigger,
  });

  return (
    <div class="view-controls">
      <div class="appearance" ref={root}>
        <button
          ref={trigger}
          type="button"
          class="icon-button"
          aria-label="Appearance"
          title="Appearance"
          aria-haspopup="dialog"
          aria-expanded={open()}
          aria-controls={open() ? id : undefined}
          onClick={toggle}
        >
          <Icon name="appearance" />
        </button>
        <Show when={open()}>
          <div
            ref={panel}
            id={id}
            class="appearance-panel"
            role="dialog"
            aria-label="Appearance"
            tabIndex={-1}
          >
            <Show when={props.text}>
              {(text) => (
                <label>
                  <span class="appearance-label">
                    Text size <output>{look.readerFont()} px</output>
                  </span>
                  <input
                    ref={size}
                    aria-label="Text size"
                    type="range"
                    min="12"
                    max="32"
                    step="1"
                    value={look.readerFont()}
                    disabled={text().disabled}
                    onInput={(event) => look.setReaderFont(Number(event.currentTarget.value))}
                  />
                </label>
              )}
            </Show>
            <ThemeSwitch
              theme={look.theme()}
              onTheme={look.setTheme}
              disabled={props.themeDisabled}
            />
            <Show when={props.pages}>
              <label class="check-field">
                <input
                  type="checkbox"
                  checked={look.originalPages()}
                  onChange={(event) => look.setOriginalPages(event.currentTarget.checked)}
                />
                Keep the PDF's own page colors
              </label>
            </Show>
            <Show when={look.desktop}>
              <fieldset>
                <legend>Interface size</legend>
                <div class="stepper">
                  <button
                    type="button"
                    aria-label="Smaller interface"
                    disabled={look.scale() <= MIN_SCALE}
                    onClick={() => look.stepScale(-1)}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    aria-label="Match this display"
                    aria-pressed={look.chosenScale() === null}
                    title="Match this display (Ctrl+0)"
                    onClick={() => look.setScale(null)}
                  >
                    {look.scale()}%{look.chosenScale() === null ? " · automatic" : ""}
                  </button>
                  <button
                    type="button"
                    aria-label="Larger interface"
                    disabled={look.scale() >= MAX_SCALE}
                    onClick={() => look.stepScale(1)}
                  >
                    +
                  </button>
                </div>
              </fieldset>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={look.desktop}>
        <button
          type="button"
          class="icon-button"
          aria-label={look.fullscreen() ? "Leave full screen" : "Full screen"}
          title={look.fullscreen() ? "Leave full screen (Esc)" : "Full screen (F11)"}
          onClick={() => void look.setFullscreen(!look.fullscreen())}
        >
          <Icon name={look.fullscreen() ? "shrink" : "expand"} />
        </button>
      </Show>
    </div>
  );
}
