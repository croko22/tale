import { createMemo, For, Show } from "solid-js";
import type { Book_Serialize } from "../../bindings";
import type { Library } from "../../library";
import type { Appearance } from "../../primitives/createAppearance";
import { samples } from "../../samples";
import { Icon } from "../ui/Icon";
import { ViewControls } from "../ui/ViewControls";
import { ImportedBookCard, SampleBookCard } from "./BookCard";
import { BookShelf } from "./BookShelf";
import { ContinueReading } from "./ContinueReading";
import { EmptyShelf } from "./EmptyShelf";
import { WelcomeBanner } from "./WelcomeBanner";

/** Main library view: tools, the book being read, and the two shelves. */
export function LibraryView(props: {
  library: Library;
  appearance: Appearance;
  layout: "grid" | "list";
  onLayout: (layout: "grid" | "list") => void;
  sectionTitle: string;
  onAddBooks: () => void;
  onLocate: () => void;
  onOpenImported: (book: Book_Serialize) => void;
}) {
  const library = props.library;
  const browsing = () => library.filter() === "all" && !library.query();
  const empty = () => library.activeImported().length === 0;
  /** The first visit: the welcome replaces a shelf that would only repeat it. */
  const welcoming = () => browsing() && library.status() === "ready" && empty() && !library.error();
  /** The book read last, unless it is finished or its file is gone. */
  const current = createMemo(() =>
    library
      .activeImported()
      .filter((book) => book.available && book.progress && book.status !== "finished")
      .reduce<Book_Serialize | undefined>(
        (latest, book) =>
          (book.progress?.updatedAt ?? 0) > (latest?.progress?.updatedAt ?? 0) ? book : latest,
        undefined,
      ),
  );
  return (
    <>
      <header class="topbar">
        <div class="library-title">
          <h1>{library.filter() === "all" ? "Your library" : props.sectionTitle}</h1>
        </div>
        <div class="library-tools">
          <label class="search-field">
            <Icon name="search" size={17} />
            <input
              type="search"
              aria-label="Search library"
              placeholder="Search your shelf…"
              value={library.query()}
              onInput={(event) => library.setQuery(event.currentTarget.value)}
            />
          </label>
          <fieldset class="view-switch" aria-label="Library layout">
            <button
              type="button"
              class="icon-button"
              aria-label="Grid view"
              aria-pressed={props.layout === "grid"}
              onClick={() => props.onLayout("grid")}
            >
              <Icon name="grid" size={17} />
            </button>
            <button
              type="button"
              class="icon-button"
              aria-label="List view"
              aria-pressed={props.layout === "list"}
              onClick={() => props.onLayout("list")}
            >
              <Icon name="list" size={19} />
            </button>
          </fieldset>
          <button type="button" class="primary-button" onClick={() => props.onAddBooks()}>
            <Icon name="plus" size={18} /> Add books
          </button>
          <ViewControls appearance={props.appearance} />
        </div>
      </header>
      <div class="library-content">
        <Show when={welcoming()}>
          <WelcomeBanner
            onAddBooks={() => props.onAddBooks()}
            onExplore={() => library.openSample(samples[0])}
          />
        </Show>
        <Show when={browsing() && current()}>
          {(book) => <ContinueReading book={book()} onOpen={() => props.onOpenImported(book())} />}
        </Show>
        <Show when={!welcoming()}>
          <BookShelf
            class="imported-shelf"
            label="Imported books"
            title="Your books"
            description={
              library.filter() === "trash"
                ? library.trashedImported().length === 0
                  ? "Removed books stay here until you delete them permanently."
                  : `${library.trashedImported().length} removed ${library.trashedImported().length === 1 ? "book" : "books"}. Their files are untouched.`
                : empty()
                  ? "EPUB and PDF files you add appear here."
                  : `${library.activeImported().length} ${library.activeImported().length === 1 ? "book" : "books"}`
            }
          >
            <Show when={library.status() === "unavailable" || library.error()}>
              <div
                class="library-warning"
                role={library.status() === "unavailable" ? "status" : "alert"}
              >
                <Icon name="info" size={16} />
                <span>
                  {library.error() ??
                    "The local library is unavailable in this preview. Run just dev for the desktop app."}
                </span>
                <Show when={library.status() === "ready"}>
                  <button type="button" class="text-button" onClick={() => void library.load()}>
                    Reload library
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={library.status() !== "unavailable"}>
              <Show
                when={library.visibleImported().length > 0}
                fallback={
                  <EmptyShelf
                    class="library-empty"
                    icon={
                      library.filter() === "trash"
                        ? "trash"
                        : empty()
                          ? "plus"
                          : library.filter() === "favorites"
                            ? "heart"
                            : "book"
                    }
                    iconSize={30}
                    title={
                      library.filter() === "trash"
                        ? library.query()
                          ? "No trashed books found"
                          : "Trash is empty"
                        : empty()
                          ? "Add your first book"
                          : library.query()
                            ? "No imported books found"
                            : library.filter() === "favorites"
                              ? "No imported favorites yet"
                              : "No imported books in this view"
                    }
                    message={
                      library.filter() === "trash"
                        ? "Books you remove from your library stay here until you delete them permanently."
                        : empty()
                          ? "Choose EPUB or PDF files, or drop books and folders onto the window."
                          : "Try another search or add another book."
                    }
                    action={
                      library.filter() !== "trash" && empty()
                        ? { label: "Add books", icon: "arrow", onClick: () => props.onAddBooks() }
                        : undefined
                    }
                  />
                }
              >
                <div class={`book-shelf ${props.layout}`}>
                  <For each={library.visibleImported()}>
                    {(book) => (
                      <ImportedBookCard
                        book={book}
                        onToggleFavorite={() => void library.toggleImportedFavorite(book)}
                        onStatusChange={(status) => void library.setImportedStatus(book, status)}
                        onOpen={() => props.onOpenImported(book)}
                        onLocate={() => props.onLocate()}
                        onTrash={() => void library.trashImported(book)}
                        onRestore={() => void library.restoreImported(book)}
                        onDeletePermanently={() => void library.deleteImportedPermanently(book)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </BookShelf>
        </Show>
        <Show when={library.filter() !== "trash"}>
          <BookShelf
            label="Sample books"
            title="Sample excerpts"
            description={`${library.visibleSamples().length} short excerpts. Changes here are not saved.`}
          >
            <div class={`book-shelf ${props.layout}`}>
              <For
                each={library.visibleSamples()}
                fallback={
                  <EmptyShelf
                    icon={library.filter() === "favorites" ? "heart" : "book"}
                    iconSize={32}
                    title={
                      library.query()
                        ? "No books found"
                        : library.filter() === "favorites"
                          ? "No favorites yet"
                          : library.filter() === "completed"
                            ? "A new chapter awaits"
                            : "Start something good"
                    }
                    message={
                      library.query()
                        ? "Try another title or author."
                        : "Open a sample excerpt to explore your reading space."
                    }
                    action={
                      library.query()
                        ? { label: "Clear search", onClick: () => library.setQuery("") }
                        : undefined
                    }
                  />
                }
              >
                {(book) => (
                  <SampleBookCard
                    book={book}
                    position={library.sampleState(book.id).position}
                    favorite={library.sampleState(book.id).favorite}
                    onOpen={() => library.openSample(book)}
                    onToggleFavorite={() => library.toggleSampleFavorite(book.id)}
                  />
                )}
              </For>
            </div>
          </BookShelf>
        </Show>
      </div>
    </>
  );
}
