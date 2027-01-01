import { createMemo, createSignal } from "solid-js";
import { type AppError, type Book_Serialize, commands, type ReadingStatus } from "./bindings";
import { type SampleBook, samples } from "./samples";

export type LibraryFilter = "all" | "reading" | "completed" | "favorites" | "trash";
export type LibraryStatus = "loading" | "ready" | "unavailable";

export type ImportState = {
  busy: boolean;
  message?: string;
  error?: string;
  /** Files finished so far, while more than one is being added. */
  progress?: { done: number; total: number };
};

/** Files added side by side; more would only compete for the same disk. */
const IMPORT_LANES = 3;
/** Failures named one by one before the rest are only counted. */
const NAMED_FAILURES = 5;

/** Every file added since the library was last idle, across picks and drops. */
type ImportBatch = {
  waiting: string[];
  /** Files waiting or being read; adding one again must not import it twice. */
  pending: Set<string>;
  lanes: number;
  done: number;
  total: number;
  added: Map<number, Book_Serialize>;
  failed: { name: string; reason: string }[];
  /** Failed picks or drops, which have no file to name. */
  problems: string[];
};

/** The durable library commands the library module needs, with Tauri kept outside. */
export type LibraryGateway = {
  listBooks: () => Promise<Book_Serialize[]>;
  /** Opens the native picker in Rust; resolves to the granted paths, empty on cancel. */
  pickBooks: () => Promise<string[]>;
  /** The same for every book inside one folder. */
  pickBookFolder: () => Promise<string[]>;
  /** Replaces dropped folders with the books inside them. */
  expandDrop: (paths: string[]) => Promise<string[]>;
  importBook: (path: string) => Promise<Book_Serialize>;
  setBookFavorite: (id: number, favorite: boolean) => Promise<Book_Serialize>;
  setBookStatus: (id: number, status: ReadingStatus) => Promise<Book_Serialize>;
  trashBook: (id: number) => Promise<Book_Serialize>;
  restoreBook: (id: number) => Promise<Book_Serialize>;
  deleteBookPermanently: (id: number) => Promise<void>;
};

type CommandResult<T> = { status: "ok"; data: T } | { status: "error"; error: AppError };

type ShelfEntry =
  | {
      kind: "sample";
      book: SampleBook;
      favorite: boolean;
      position: number | undefined;
    }
  | { kind: "imported"; book: Book_Serialize };

async function unwrap<T>(result: Promise<CommandResult<T>>): Promise<T> {
  const outcome = await result;
  if (outcome.status === "error") throw outcome.error;
  return outcome.data;
}

const commandGateway: LibraryGateway = {
  listBooks: () => unwrap(commands.listBooks()),
  pickBooks: () => unwrap(commands.pickBooks()),
  pickBookFolder: () => unwrap(commands.pickBookFolder()),
  expandDrop: (paths) => unwrap(commands.expandDrop(paths)),
  importBook: (path) => unwrap(commands.importBook(path)),
  setBookFavorite: (id, favorite) => unwrap(commands.setBookFavorite(id, favorite)),
  setBookStatus: (id, status) => unwrap(commands.setBookStatus(id, status)),
  trashBook: (id) => unwrap(commands.trashBook(id)),
  restoreBook: (id) => unwrap(commands.restoreBook(id)),
  deleteBookPermanently: async (id) => {
    await unwrap(commands.deleteBookPermanently(id));
  },
};

export function errorMessage(
  error: unknown,
  fallback = "The book could not be imported. Choose another EPUB or PDF.",
): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const { message } = error as Partial<AppError>;
    if (typeof message === "string") return message;
  }
  return fallback;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function importProgress(batch: ImportBatch, current: string): ImportState {
  if (batch.total === 1) return { busy: true, message: `Reading ${fileName(current)}…` };
  const { done, total } = batch;
  return { busy: true, message: `Adding books… ${done} of ${total}`, progress: { done, total } };
}

function importSummary({ added, failed, problems, total }: ImportBatch): ImportState {
  const next: ImportState = { busy: false };
  const [book] = added.values();
  if (added.size > 1) next.message = `Imported ${added.size} books.`;
  else if (book) {
    next.message = `“${book.title}” is in your library${book.available ? "" : " (file needs locating)"}.`;
  }
  const errors = [...problems];
  if (total === 1 && failed[0]) errors.push(failed[0].reason);
  else {
    for (const { name, reason } of failed.slice(0, NAMED_FAILURES))
      errors.push(`Could not add ${name}: ${reason}`);
    const more = failed.length - NAMED_FAILURES;
    if (more > 0) errors.push(`Could not add ${more} more ${more === 1 ? "file" : "files"}.`);
  }
  if (errors.length) next.error = errors.join("\n");
  return next;
}

function isTrashed(entry: ShelfEntry): boolean {
  return entry.kind === "imported" && entry.book.deletedAt != null;
}

function isFavorite(entry: ShelfEntry): boolean {
  return entry.kind === "sample" ? entry.favorite : entry.book.favorite;
}

function isReading(entry: ShelfEntry): boolean {
  if (entry.kind === "imported") return entry.book.status === "reading";
  return entry.position !== undefined && entry.position < entry.book.sentences.length - 1;
}

function isCompleted(entry: ShelfEntry): boolean {
  if (entry.kind === "imported") return entry.book.status === "finished";
  return entry.position === entry.book.sentences.length - 1;
}

function matchesFilter(entry: ShelfEntry, filter: LibraryFilter): boolean {
  if (filter === "trash") return isTrashed(entry);
  // Trashed records live only in the trash view; samples never do.
  if (isTrashed(entry)) return false;
  if (filter === "favorites") return isFavorite(entry);
  if (filter === "reading") return isReading(entry);
  if (filter === "completed") return isCompleted(entry);
  return true;
}

function matchesQuery(entry: ShelfEntry, query: string): boolean {
  const author =
    entry.kind === "sample" ? entry.book.author : (entry.book.author ?? "unknown author");
  return `${entry.book.title} ${author}`.toLowerCase().includes(query.trim().toLowerCase());
}

/**
 * Owns the library: sample records, durable imported records, shelves,
 * counts, filter/search selection, and every state transition that differs
 * between session-only samples and persisted books.
 */
export function createLibrary(gateway: LibraryGateway = commandGateway) {
  const [imported, setImported] = createSignal<Book_Serialize[]>([]);
  const [status, setStatus] = createSignal<LibraryStatus>("loading");
  const [error, setError] = createSignal<string>();
  const [filter, setFilter] = createSignal<LibraryFilter>("all");
  const [query, setQuery] = createSignal("");
  const [favorites, setFavorites] = createSignal<string[]>([]);
  const [positions, setPositions] = createSignal<Record<string, number | undefined>>({});
  const [activeId, setActiveId] = createSignal<string>();
  const [importState, setImportState] = createSignal<ImportState>({ busy: false });
  let batch: ImportBatch | undefined;

  const entries = createMemo<ShelfEntry[]>(() => [
    ...samples.map((book) => ({
      kind: "sample" as const,
      book,
      favorite: favorites().includes(book.id),
      position: positions()[book.id],
    })),
    ...imported().map((book) => ({ kind: "imported" as const, book })),
  ]);

  const visibleEntries = createMemo(() =>
    entries().filter((entry) => matchesFilter(entry, filter()) && matchesQuery(entry, query())),
  );

  const visibleSamples = createMemo(() =>
    visibleEntries().flatMap((entry) => (entry.kind === "sample" ? [entry.book] : [])),
  );

  const visibleImported = createMemo(() =>
    visibleEntries().flatMap((entry) => (entry.kind === "imported" ? [entry.book] : [])),
  );

  const activeImported = createMemo(() => imported().filter((book) => book.deletedAt == null));
  const trashedImported = createMemo(() => imported().filter((book) => book.deletedAt != null));

  const activeSample = createMemo(() => samples.find((book) => book.id === activeId()));
  const currentPosition = () => positions()[activeId() ?? ""] ?? 0;

  const count = (value: LibraryFilter) =>
    entries().filter((entry) => matchesFilter(entry, value)).length;

  const sampleState = (id: string) => ({
    favorite: favorites().includes(id),
    position: positions()[id],
  });

  function replaceImported(updated: Book_Serialize) {
    setImported((previous) => previous.map((entry) => (entry.id === updated.id ? updated : entry)));
  }

  async function load(): Promise<void> {
    try {
      const books = await gateway.listBooks();
      setImported(books);
      setStatus("ready");
      setError(undefined);
    } catch (cause) {
      setStatus("unavailable");
      setError(errorMessage(cause));
    }
  }

  /**
   * Imports files a few at a time in the background; one that fails does not
   * stop the rest. Files added while an import runs join it.
   */
  async function importBooks(paths: string[]): Promise<void> {
    if (!paths.length) return;
    batch ??= {
      waiting: [],
      pending: new Set(),
      lanes: 0,
      done: 0,
      total: 0,
      added: new Map(),
      failed: [],
      problems: [],
    };
    const current = batch;
    const fresh = [...new Set(paths)].filter((path) => !current.pending.has(path));
    if (!fresh.length) return;
    for (const path of fresh) current.pending.add(path);
    current.waiting.push(...fresh);
    current.total += fresh.length;
    setImportState(importProgress(current, fresh[0]));
    const free = Math.min(IMPORT_LANES - current.lanes, fresh.length);
    current.lanes += free;
    await Promise.all(Array.from({ length: free }, () => importLane(current)));
    if (batch !== current || current.done < current.total) return;
    batch = undefined;
    setImportState(importSummary(current));
  }

  async function importLane(current: ImportBatch): Promise<void> {
    for (let path = current.waiting.shift(); path; path = current.waiting.shift()) {
      try {
        const book = await gateway.importBook(path);
        setImported((previous) =>
          previous.some((entry) => entry.id === book.id)
            ? previous.map((entry) => (entry.id === book.id ? book : entry))
            : [book, ...previous],
        );
        current.added.set(book.id, book);
        setStatus("ready");
      } catch (cause) {
        current.failed.push({ name: fileName(path), reason: errorMessage(cause) });
      }
      current.pending.delete(path);
      current.done += 1;
      if (current.done < current.total) setImportState(importProgress(current, path));
    }
    current.lanes -= 1;
  }

  /** Asks Rust to open the file dialog; only paths it returns can be imported. */
  function pickBooks(): Promise<string[]> {
    return gateway.pickBooks();
  }

  function pickBookFolder(): Promise<string[]> {
    return gateway.pickBookFolder();
  }

  function expandDrop(paths: string[]): Promise<string[]> {
    return gateway.expandDrop(paths);
  }

  /** Reports a failed pick or drop, once any running import is done. */
  function failImport(cause: unknown) {
    if (batch) batch.problems.push(errorMessage(cause));
    else setImportState({ busy: false, error: errorMessage(cause) });
  }

  /** Clears the last result; a running import keeps reporting. */
  function resetImport() {
    if (!batch) setImportState({ busy: false });
  }

  function reportError(cause: unknown) {
    setError(errorMessage(cause));
  }

  async function toggleImportedFavorite(book: Book_Serialize): Promise<void> {
    try {
      const updated = await gateway.setBookFavorite(book.id, !book.favorite);
      replaceImported(updated);
      setError(undefined);
    } catch (cause) {
      setError(`Could not update the favorite. ${errorMessage(cause)}`);
    }
  }

  async function setImportedStatus(book: Book_Serialize, next: ReadingStatus): Promise<void> {
    try {
      const updated = await gateway.setBookStatus(book.id, next);
      replaceImported(updated);
      setError(undefined);
    } catch (cause) {
      setError(`Could not update the reading status. ${errorMessage(cause)}`);
    }
  }

  async function trashImported(book: Book_Serialize): Promise<void> {
    try {
      const updated = await gateway.trashBook(book.id);
      replaceImported(updated);
      setError(undefined);
    } catch (cause) {
      setError(`Could not move the book to the trash. ${errorMessage(cause)}`);
    }
  }

  async function restoreImported(book: Book_Serialize): Promise<void> {
    try {
      const updated = await gateway.restoreBook(book.id);
      replaceImported(updated);
      setError(undefined);
    } catch (cause) {
      setError(`Could not restore the book. ${errorMessage(cause)}`);
    }
  }

  async function deleteImportedPermanently(book: Book_Serialize): Promise<void> {
    try {
      await gateway.deleteBookPermanently(book.id);
      setImported((previous) => previous.filter((entry) => entry.id !== book.id));
      setError(undefined);
    } catch (cause) {
      setError(`Could not delete the book. ${errorMessage(cause)}`);
    }
  }

  function toggleSampleFavorite(id: string) {
    setFavorites((previous) =>
      previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id],
    );
  }

  function openSample(book: SampleBook) {
    setActiveId(book.id);
    setPositions((previous) => ({ ...previous, [book.id]: previous[book.id] ?? 0 }));
  }

  function closeBook() {
    setActiveId(undefined);
  }

  function selectSampleSentence(index: number) {
    const book = activeSample();
    if (!book) return;
    setPositions((previous) => ({
      ...previous,
      [book.id]: Math.max(0, Math.min(index, book.sentences.length - 1)),
    }));
  }

  function navigate(value: LibraryFilter) {
    setFilter(value);
    setActiveId(undefined);
    setQuery("");
  }

  return {
    imported,
    status,
    error,
    filter,
    query,
    importState,
    visibleSamples,
    visibleImported,
    activeImported,
    trashedImported,
    activeSample,
    currentPosition,
    count,
    sampleState,
    load,
    pickBooks,
    pickBookFolder,
    expandDrop,
    importBooks,
    failImport,
    resetImport,
    reportError,
    toggleImportedFavorite,
    setImportedStatus,
    trashImported,
    restoreImported,
    deleteImportedPermanently,
    toggleSampleFavorite,
    openSample,
    closeBook,
    selectSampleSentence,
    navigate,
    setQuery,
  };
}

export type Library = ReturnType<typeof createLibrary>;
