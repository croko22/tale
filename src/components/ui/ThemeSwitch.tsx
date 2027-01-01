import { For } from "solid-js";
import type { Theme } from "../../bindings";

const THEMES: readonly { id: Theme; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
  { id: "sepia", label: "Sepia" },
];

/** The three themes, each shown as a small page in its own colours. */
export function ThemeSwitch(props: {
  theme: Theme;
  disabled?: boolean;
  onTheme: (theme: Theme) => void;
}) {
  return (
    <fieldset disabled={props.disabled}>
      <legend>Theme</legend>
      <div class="theme-switch">
        <For each={THEMES}>
          {(option) => (
            <button
              type="button"
              class="theme-option"
              aria-label={`${option.label} theme`}
              aria-pressed={props.theme === option.id}
              onClick={() => props.onTheme(option.id)}
            >
              <span class="theme-sample" data-theme={option.id} aria-hidden="true">
                <span>Aa</span>
              </span>
              {option.label}
            </button>
          )}
        </For>
      </div>
    </fieldset>
  );
}
