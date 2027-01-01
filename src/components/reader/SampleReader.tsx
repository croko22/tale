import { For } from "solid-js";
import { ViewControls } from "../../components/ui/ViewControls";
import type { Appearance } from "../../primitives/createAppearance";
import type { SampleBook } from "../../samples";
import { Icon } from "../ui/Icon";

/** Reading view for a bundled sample excerpt. */
export function SampleReader(props: {
  book: SampleBook;
  appearance: Appearance;
  position: number;
  onSelectSentence: (index: number) => void;
  onBack: () => void;
}) {
  return (
    <>
      <header class="topbar reader-topbar">
        <button
          type="button"
          class="text-button"
          aria-label="Back to library"
          onClick={() => props.onBack()}
        >
          <Icon name="back" size={18} />
          <span>Library</span>
        </button>
        <span class="reader-book-title">{props.book.title}</span>
        <ViewControls appearance={props.appearance} />
      </header>
      <div class="reader-content">
        <div class="reader-context">
          <span>Sample excerpt</span>
          <span>Public domain</span>
        </div>
        <article class="reading-page">
          <p class="reader-author">{props.book.author}</p>
          <h1>{props.book.title}</h1>
          <h2>{props.book.chapter}</h2>
          <p class="reader-hint">Select a sentence to explore the reading position.</p>
          <section class="book-text" aria-label="Book text">
            <For each={props.book.sentences}>
              {(sentence, index) => (
                <p>
                  <button
                    type="button"
                    class="sentence"
                    aria-pressed={props.position === index()}
                    onClick={() => props.onSelectSentence(index())}
                  >
                    {sentence}
                  </button>
                </p>
              )}
            </For>
          </section>
          <div class="excerpt-end">
            <p>End of sample excerpt</p>
            <small>Add an EPUB or PDF to read a whole book.</small>
          </div>
        </article>
      </div>
    </>
  );
}
