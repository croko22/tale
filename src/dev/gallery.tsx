import { For, onMount } from "solid-js";
import { render } from "solid-js/web";
import { ImportedReader } from "../ImportedReader";
import { createAppearance, type Theme } from "../primitives/createAppearance";
import { createReader } from "../reader";
import { type GalleryFixture, galleryFixtures } from "./gallery-fixtures";
import "../styles/index.css";
import "./gallery.css";

const THEMES: Theme[] = ["dark", "light", "sepia"];

/**
 * One fixture rendered in its own themed host. The preview uses the production
 * ImportedReader with the fixture's injected gateway: no Tauri IPC, no file
 * picker, no persistence. Reset closes and reopens the fixture, restoring its
 * initial state without touching any other preview.
 */
function GalleryPreview(props: { fixture: GalleryFixture; initialTheme: Theme }) {
  const appearance = createAppearance({ theme: props.initialTheme });
  const reader = createReader(props.fixture.gateway);

  onMount(() => {
    void reader.open(props.fixture.book);
  });

  const reset = () => {
    void reader.close().then(() => reader.open(props.fixture.book));
  };

  return (
    <article
      class="gallery-preview"
      data-fixture={props.fixture.state}
      aria-label={`${props.fixture.label} · ${props.initialTheme}`}
    >
      <header class="gallery-preview-bar">
        <h3>{props.fixture.label}</h3>
        <button type="button" class="text-button" onClick={reset}>
          Reset
        </button>
      </header>
      <p class="gallery-preview-hint">{props.fixture.hint}</p>
      <div class="workspace gallery-stage" data-theme={appearance.theme()}>
        <ImportedReader
          reader={reader}
          appearance={appearance}
          onClose={() => void reader.close()}
        />
      </div>
    </article>
  );
}

/** Dev-only gallery grid: every fixture across all three reader themes. */
export function Gallery() {
  const fixtures = galleryFixtures();

  return (
    <main class="gallery-shell">
      <header class="gallery-header">
        <h1>Reader states gallery</h1>
        <p>
          Dev-only preview of the production reader across fixtures and themes. No Tauri IPC and no
          persistence; open it with the <code>?gallery</code> query on the dev server.
        </p>
      </header>
      <div class="gallery-matrix">
        <For each={THEMES}>
          {(theme) => (
            <section class="gallery-column" aria-label={`${theme} theme previews`}>
              <h2 class="gallery-column-title">{theme}</h2>
              <For each={fixtures}>
                {(fixture) => <GalleryPreview fixture={fixture} initialTheme={theme} />}
              </For>
            </section>
          )}
        </For>
      </div>
    </main>
  );
}

/** Dev-only mount for the reader states gallery (`?gallery`). Returns the disposal. */
export function mountGallery(root: HTMLElement) {
  return render(() => <Gallery />, root);
}
