import { For, Show } from "solid-js";
import { Icon } from "./components/ui/Icon";
import { ViewControls } from "./components/ui/ViewControls";
import type { Appearance } from "./primitives/createAppearance";
import type { Reader } from "./reader";

/**
 * Full reading view for an imported document. It renders extracted text only,
 * so imported markup and scripts never run in the webview.
 */
export function ImportedReader(props: {
  reader: Reader;
  appearance: Appearance;
  onClose: () => void;
}) {
  const reader = props.reader;
  const book = () => reader.book();
  const format = () => (book()?.format === "pdf" ? "PDF" : "EPUB");
  const lastChapter = () => reader.chapterIndex() >= reader.chapters().length - 1;

  return (
    <>
      <header class="topbar reader-topbar">
        <button
          type="button"
          class="text-button"
          aria-label="Back to library"
          onClick={props.onClose}
        >
          <Icon name="back" size={18} />
          <span>Library</span>
        </button>
        <span class="reader-book-title">{book()?.title}</span>
        <ViewControls appearance={props.appearance} />
      </header>

      <Show when={reader.status() === "loading"}>
        <div class="reader-content">
          <p class="reader-hint" role="status">
            Opening “{book()?.title}”…
          </p>
        </div>
      </Show>

      <Show when={reader.status() === "error"}>
        <div class="reader-content">
          <div class="reading-page">
            <p class="import-error" role="alert">
              {reader.error()}
            </p>
            <button type="button" class="text-button" onClick={props.onClose}>
              <Icon name="back" size={18} /> Back to library
            </button>
          </div>
        </div>
      </Show>

      <Show when={reader.status() === "ready" && reader.chapter()}>
        {(chapter) => (
          <div class="reader-content">
            <div class="reader-context">
              <span>{format()}</span>
              <span>
                Chapter {reader.chapterIndex() + 1} of {reader.chapters().length}
              </span>
            </div>
            <article class="reading-page">
              <p class="reader-author">{book()?.author ?? "Unknown author"}</p>
              <h1>{book()?.title}</h1>
              <h2>{chapter().title}</h2>
              <p class="reader-hint">
                {reader.preservesPdfPosition()
                  ? "You can read from the beginning here. Your saved PDF position will not change."
                  : "Select a sentence to mark your place. Progress is saved in your local library."}
              </p>
              <section class="book-text" aria-label="Book text">
                <For each={chapter().sentences}>
                  {(sentence, index) => (
                    <p>
                      <button
                        type="button"
                        class="sentence"
                        aria-pressed={reader.chapterSentenceOffset() === index()}
                        onClick={() => reader.selectSentence(reader.chapterStart() + index())}
                      >
                        {sentence}
                      </button>
                    </p>
                  )}
                </For>
              </section>
              <div class="excerpt-end">
                <p>Chapter {reader.chapterIndex() + 1}</p>
                <div class="playback-controls">
                  <button
                    type="button"
                    class="text-button"
                    disabled={reader.chapterIndex() === 0}
                    onClick={() => reader.previousChapter()}
                  >
                    <Icon name="previous" size={16} /> Previous chapter
                  </button>
                  <button
                    type="button"
                    class="text-button"
                    disabled={lastChapter()}
                    onClick={() => reader.nextChapter()}
                  >
                    Next chapter <Icon name="next" size={16} />
                  </button>
                </div>
              </div>
            </article>
          </div>
        )}
      </Show>

      <section class="player-bar" aria-label="Reading controls">
        <Show
          when={reader.status() === "ready" && reader.chapter()}
          fallback={
            <>
              <span class="player-icon">
                <Icon name="headphones" size={23} />
              </span>
              <div class="player-copy">
                <strong>{book()?.title}</strong>
                <span>
                  {reader.status() === "error"
                    ? "This book could not be opened."
                    : "Opening the saved document…"}
                </span>
              </div>
            </>
          }
        >
          <div class="player-copy">
            <strong>{book()?.title}</strong>
            <span>
              Sentence {reader.sentenceIndex() + 1} of {reader.totalSentences()} ·{" "}
              {reader.chapter()?.title}
            </span>
          </div>
          <div class="playback-controls">
            <button
              type="button"
              class="icon-button"
              aria-label="Previous sentence"
              disabled={reader.sentenceIndex() === 0}
              onClick={() => reader.previousSentence()}
            >
              <Icon name="previous" />
            </button>
            <button
              type="button"
              class="play-button"
              aria-label="Play"
              disabled
              title="Listening is unavailable in text view"
            >
              <Icon name="play" size={22} />
            </button>
            <button
              type="button"
              class="icon-button"
              aria-label="Next sentence"
              disabled={reader.sentenceIndex() >= reader.totalSentences() - 1}
              onClick={() => reader.nextSentence()}
            >
              <Icon name="next" />
            </button>
          </div>
          <span class="audio-unavailable">
            <Icon name="headphones" size={16} /> Listening is unavailable in text view
          </span>
        </Show>
      </section>
    </>
  );
}
