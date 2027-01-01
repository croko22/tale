import { createSignal, Show } from "solid-js";
import type { Book_Serialize, ReadingStatus } from "../../bindings";
import type { SampleBook } from "../../samples";
import { Icon } from "../ui/Icon";
import { BookCover } from "./BookCover";
import { ImportedBookCover } from "./ImportedBookCover";

function formatLabel(format: Book_Serialize["format"]): string {
  return format === "epub" ? "EPUB" : "PDF";
}

/** Library record card for an imported EPUB or PDF. */
export function ImportedBookCard(props: {
  book: Book_Serialize;
  onToggleFavorite: () => void;
  onStatusChange: (status: ReadingStatus) => void;
  onOpen: () => void;
  onLocate: () => void;
  onTrash: () => void;
  onRestore: () => void;
  onDeletePermanently: () => void;
}) {
  const book = () => props.book;
  const trashed = () => book().deletedAt != null;
  const [confirmingDelete, setConfirmingDelete] = createSignal(false);
  return (
    <article class="book-card imported-book" aria-label={book().title}>
      <button
        type="button"
        class="book-open imported-book-open"
        aria-label={`Open ${book().title}`}
        disabled={!book().available || trashed()}
        onClick={() => props.onOpen()}
      >
        <ImportedBookCover book={book()} />
        <span class="book-details">
          <span class="book-title">{book().title}</span>
          <span class="book-author">
            {book().author ?? "Unknown author"}
            <span class="book-format">{formatLabel(book().format)}</span>
          </span>
        </span>
      </button>
      <Show
        when={trashed()}
        fallback={
          <div class="imported-controls">
            <label class="status-field">
              <select
                aria-label={`Status for ${book().title}`}
                value={book().status}
                onChange={(event) =>
                  props.onStatusChange(event.currentTarget.value as ReadingStatus)
                }
              >
                <option value="unread">Unread</option>
                <option value="reading">Reading</option>
                <option value="finished">Finished</option>
              </select>
            </label>
            <button
              type="button"
              class="icon-button favorite-button"
              aria-label={`${book().favorite ? "Remove" : "Add"} ${book().title} ${book().favorite ? "from" : "to"} favorites`}
              aria-pressed={book().favorite}
              onClick={() => props.onToggleFavorite()}
            >
              <Icon name="heart" size={17} />
            </button>
            <button
              type="button"
              class="icon-button trash-trigger"
              aria-label={`Move ${book().title} to the trash`}
              title="Move to trash"
              onClick={() => props.onTrash()}
            >
              <Icon name="trash" size={17} />
            </button>
          </div>
        }
      >
        <div class="trash-actions">
          <button
            type="button"
            class="text-button"
            aria-label={`Restore ${book().title}`}
            onClick={() => props.onRestore()}
          >
            Restore
          </button>
          <Show
            when={confirmingDelete()}
            fallback={
              <button
                type="button"
                class="text-button danger-button"
                aria-label={`Delete ${book().title} permanently`}
                onClick={() => setConfirmingDelete(true)}
              >
                Delete permanently
              </button>
            }
          >
            <span class="trash-warning">This cannot be undone.</span>
            <button
              type="button"
              class="text-button danger-button"
              aria-label={`Confirm permanent deletion of ${book().title}`}
              onClick={() => props.onDeletePermanently()}
            >
              Delete
            </button>
            <button type="button" class="text-button" onClick={() => setConfirmingDelete(false)}>
              Cancel
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!trashed() && !book().available}>
        <div class="missing-file" role="status">
          <Icon name="info" size={15} />
          <span>
            <strong>File missing from its last path</strong>
            <span>Locate the same file to restore access.</span>
          </span>
          <button type="button" class="text-button" onClick={() => props.onLocate()}>
            Locate file
          </button>
        </div>
      </Show>
    </article>
  );
}

/** Card for one bundled sample excerpt. */
export function SampleBookCard(props: {
  book: SampleBook;
  position: number | undefined;
  favorite: boolean;
  onOpen: () => void;
  onToggleFavorite: () => void;
}) {
  const book = () => props.book;
  const hasPosition = () => props.position !== undefined;
  return (
    <article class="book-card">
      <button
        type="button"
        class="book-open"
        aria-label={`Open ${book().title}`}
        onClick={() => props.onOpen()}
      >
        <BookCover
          edition="SAMPLE"
          title={book().title}
          ornament={book().ornament}
          author={book().author}
          year={book().year}
          tone={book().tone}
        />
        <span class="book-details">
          <span class="book-title">{book().title}</span>
          <span class="book-author">{book().author}</span>
        </span>
      </button>
      <div class="book-card-footer">
        <span>
          {hasPosition()
            ? `Sentence ${(props.position ?? 0) + 1} of ${book().sentences.length}`
            : book().genre}
        </span>
        <button
          type="button"
          class="icon-button favorite-button"
          aria-label={`${props.favorite ? "Remove" : "Add"} ${book().title} ${props.favorite ? "from" : "to"} favorites`}
          aria-pressed={props.favorite}
          onClick={() => props.onToggleFavorite()}
        >
          <Icon name="heart" size={17} />
        </button>
      </div>
      <Show when={hasPosition()}>
        <progress
          aria-label={`${book().title} excerpt position`}
          value={(props.position ?? 0) + 1}
          max={book().sentences.length}
        />
      </Show>
    </article>
  );
}
