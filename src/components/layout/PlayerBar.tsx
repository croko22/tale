import { Show } from "solid-js";
import type { SampleBook } from "../../samples";
import { BookCover } from "../library/BookCover";
import { Icon } from "../ui/Icon";

/** Bottom sentence/audio controller with an idle state when no sample is open. */
export function PlayerBar(props: {
  book?: SampleBook | null;
  position: number;
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  return (
    <section class="player-bar" aria-label="Reading controls">
      <Show
        when={props.book}
        fallback={
          <>
            <span class="player-icon">
              <Icon name="headphones" size={23} />
            </span>
            <div class="player-copy">
              <strong>Choose a book</strong>
              <span>Open one to start reading.</span>
            </div>
          </>
        }
      >
        {(book) => (
          <>
            <div class="player-book">
              <BookCover
                edition="SAMPLE"
                title={book().title}
                ornament={book().ornament}
                author={book().author}
                year={book().year}
                tone={book().tone}
                compact
              />
              <div class="player-copy">
                <strong>{book().title}</strong>
                <span>
                  Sentence {props.position + 1} of {book().sentences.length} · excerpt
                </span>
              </div>
            </div>
            <div class="playback-controls">
              <button
                type="button"
                class="icon-button"
                aria-label="Previous sentence"
                disabled={props.position === 0}
                onClick={() => props.onPrevious?.()}
              >
                <Icon name="previous" />
              </button>
              <button
                type="button"
                class="play-button"
                aria-label="Play"
                disabled
                title="Listening needs an imported book"
              >
                <Icon name="play" size={22} />
              </button>
              <button
                type="button"
                class="icon-button"
                aria-label="Next sentence"
                disabled={props.position === book().sentences.length - 1}
                onClick={() => props.onNext?.()}
              >
                <Icon name="next" />
              </button>
            </div>
            <span class="audio-unavailable">
              <Icon name="headphones" size={16} /> Listening needs an imported book
            </span>
          </>
        )}
      </Show>
    </section>
  );
}
