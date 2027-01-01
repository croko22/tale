import { isTauri } from "@tauri-apps/api/core";
import { createRenderEffect, createSignal, Match, onMount, Show, Switch } from "solid-js";
import { NarrationBar } from "./audio/NarrationBar";
import { createNarration } from "./audio/narration";
import { VoiceSetup } from "./audio/VoiceSetup";
import { type Book_Serialize, commands } from "./bindings";
import { PlayerBar } from "./components/layout/PlayerBar";
import { filters, Sidebar } from "./components/layout/Sidebar";
import { LibraryView } from "./components/library/LibraryView";
import { DropOverlay } from "./components/modals/DropOverlay";
import { ImportDialog } from "./components/modals/ImportDialog";
import { ImportNotice } from "./components/modals/ImportNotice";
import { SettingsDialog } from "./components/modals/SettingsDialog";
import { SampleReader } from "./components/reader/SampleReader";
import { EpubReader } from "./epub/EpubReader";
import { createLibrary, errorMessage } from "./library";
import { PdfReader } from "./pdf/PdfReader";
import { createAppearance } from "./primitives/createAppearance";
import { createBookImporter } from "./primitives/createBookImporter";
import { createFileDrop } from "./primitives/createFileDrop";
import { createReader } from "./reader";
import "./styles/index.css";

export default function App() {
  const library = createLibrary();
  const reader = createReader();
  const [epubBook, setEpubBook] = createSignal<Book_Serialize>();
  let closeEpub: (() => Promise<void>) | undefined;
  const [layout, setLayout] = createSignal<"grid" | "list">("grid");
  const desktop = isTauri();
  const appearance = createAppearance({ desktop, onError: library.reportError });
  const narration = desktop ? createNarration() : undefined;
  const [voiceSetup, setVoiceSetup] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [startupError, setStartupError] = createSignal("");
  const importer = createBookImporter(library);
  const drop = createFileDrop({ onDrop: importer.importDrop, onError: library.reportError });

  async function closeImported() {
    await reader.close();
    await library.load();
  }

  const reading = () => Boolean(library.activeSample() || reader.book() || epubBook());
  // On the root, so the page behind the shell and native dialogs follow it too.
  createRenderEffect(() => {
    document.documentElement.dataset.theme = appearance.theme();
  });

  onMount(() => {
    void appearance.load();
    void (async () => {
      if (desktop) {
        try {
          const status = await commands.startupStatus();
          if (status.status === "error") throw status.error;
          if (status.data) {
            setStartupError(status.data);
            return;
          }
        } catch (cause) {
          setStartupError(errorMessage(cause, "Tale could not safely open your library."));
          return;
        }
      }
      await library.load();
      await narration?.loadProviders();
    })();
  });

  const sectionTitle = () =>
    filters.find((item) => item.id === library.filter())?.label ?? "All books";

  return (
    <div
      class="app-shell"
      classList={{
        "drag-over": drop.isDragging(),
        immersive: appearance.fullscreen() && reading(),
      }}
    >
      <Show
        when={!startupError()}
        fallback={
          <main class="startup-failure" role="alert">
            <h1>Your library could not be opened safely</h1>
            <p>{startupError()}</p>
            <p>
              Tale has not reset or moved your library. Close this window and use a compatible
              build.
            </p>
          </main>
        }
      >
        <Sidebar
          activeFilter={library.filter()}
          sampleOpen={Boolean(library.activeSample())}
          readerOpen={Boolean(reader.book() || epubBook())}
          count={(filter) => library.count(filter)}
          onNavigate={(filter) => {
            if (reader.book()) void closeImported();
            if (epubBook()) {
              void closeEpub?.()
                .then(() => library.navigate(filter))
                .catch(() => undefined);
              return;
            }
            library.navigate(filter);
          }}
          onSettings={narration && (() => setSettingsOpen(true))}
        />
        <main class="workspace">
          <Switch>
            <Match when={epubBook()}>
              {(book) => (
                <EpubReader
                  book={book()}
                  appearance={appearance}
                  registerClose={(close) => {
                    closeEpub = close;
                  }}
                  narration={narration}
                  onClose={() => {
                    setEpubBook(undefined);
                    void library.load();
                  }}
                />
              )}
            </Match>
            <Match when={reader.book()}>
              {(book) => (
                <PdfReader
                  reader={reader}
                  book={book()}
                  appearance={appearance}
                  narration={narration}
                  onClose={() => void closeImported()}
                />
              )}
            </Match>
            <Match when={library.activeSample()}>
              {(book) => (
                <>
                  <SampleReader
                    book={book()}
                    appearance={appearance}
                    position={library.currentPosition()}
                    onSelectSentence={(index) => library.selectSampleSentence(index)}
                    onBack={() => library.closeBook()}
                  />
                  <Show when={!narration}>
                    <PlayerBar
                      book={book()}
                      position={library.currentPosition()}
                      onPrevious={() => library.selectSampleSentence(library.currentPosition() - 1)}
                      onNext={() => library.selectSampleSentence(library.currentPosition() + 1)}
                    />
                  </Show>
                </>
              )}
            </Match>
            <Match when={true}>
              <LibraryView
                library={library}
                appearance={appearance}
                layout={layout()}
                onLayout={setLayout}
                sectionTitle={sectionTitle()}
                onAddBooks={() => importer.openImport()}
                onLocate={() => void importer.chooseFiles()}
                onOpenImported={(book) => {
                  if (book.format === "epub") setEpubBook(book);
                  else reader.begin(book);
                }}
              />
              <Show when={!narration}>
                <PlayerBar book={null} position={0} />
              </Show>
            </Match>
          </Switch>
          <Show when={narration}>
            {(n) => <NarrationBar narration={n()} onVoices={() => setVoiceSetup(true)} />}
          </Show>
          <Show when={voiceSetup()}>
            <VoiceSetup
              onClose={() => setVoiceSetup(false)}
              onInstalled={() => narration?.loadProviders()}
              active={narration?.voice()}
              onUse={(id) => {
                void narration?.selectVoice(id);
              }}
            />
          </Show>
        </main>
        <Show when={settingsOpen() && narration}>
          {(n) => <SettingsDialog narration={n()} onClose={() => setSettingsOpen(false)} />}
        </Show>
        <Show when={drop.isDragging() && !importer.showImport()}>
          <DropOverlay />
        </Show>
        <Show
          when={importer.showImport()}
          fallback={
            <ImportNotice state={library.importState()} onDismiss={() => library.resetImport()} />
          }
        >
          <ImportDialog
            state={library.importState()}
            desktop={desktop}
            dragging={drop.isDragging()}
            onChooseFiles={() => void importer.chooseFiles()}
            onChooseFolder={() => void importer.chooseFolder()}
            onClose={importer.closeImport}
          />
        </Show>
      </Show>
    </div>
  );
}
