import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { commands } from "./bindings";

const mocks = vi.hoisted(() => {
  const book = {
    id: 1,
    contentHash: "imported-hash",
    format: "pdf" as const,
    path: "/tmp/imported.epub",
    title: "Imported Novel",
    author: "Ada Lovelace",
    coverPath: null,
    favorite: false,
    status: "reading" as const,
    addedAt: 1,
    updatedAt: 1,
    available: true,
    progress: null,
  };
  const content = {
    bookId: 1,
    format: "pdf" as const,
    chapterIndex: 0,
    nextCursor: null as string | null,
    chapter: {
      title: "Chapter One",
      paragraphs: ["First imported sentence. Second imported sentence."],
    },
  };
  return {
    book,
    content,
    listBooks: vi.fn(async () => ({ status: "ok" as const, data: [book] })),
    pickBooks: vi.fn(),
    importBook: vi.fn(),
    readBook: vi.fn(async () => ({ status: "ok" as const, data: content })),
    setBookProgress: vi.fn(
      async (_id: number, locator: string, locatorVersion: number, sentenceIndex: number) => ({
        status: "ok" as const,
        data: {
          ...book,
          progress: { locator, locatorVersion, sentenceIndex, updatedAt: 2 },
        },
      }),
    ),
    setBookFavorite: vi.fn(async (_id: number, favorite: boolean) => ({
      status: "ok" as const,
      data: { ...book, favorite },
    })),
    setBookStatus: vi.fn(async (_id: number, status: string) => ({
      status: "ok" as const,
      data: { ...book, status },
    })),
  };
});

vi.mock("./bindings", () => ({
  commands: {
    listBooks: mocks.listBooks,
    pickBooks: mocks.pickBooks,
    importBook: mocks.importBook,
    readBook: mocks.readBook,
    setBookProgress: mocks.setBookProgress,
    setBookFavorite: mocks.setBookFavorite,
    setBookStatus: mocks.setBookStatus,
  },
}));

vi.mock("./epub/EpubReader", () => ({
  EpubReader: (props: {
    book: { title: string };
    onClose(): void;
    registerClose(close: () => Promise<void>): void;
  }) => {
    props.registerClose(async () => props.onClose());
    return <section aria-label="EPUB reader">Structured EPUB: {props.book.title}</section>;
  },
}));

describe("App", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listBooks.mockResolvedValue({ status: "ok", data: [mocks.book] });
    mocks.setBookFavorite.mockImplementation(async (_id, favorite) => ({
      status: "ok",
      data: { ...mocks.book, favorite },
    }));
    mocks.setBookStatus.mockImplementation(async (_id, status) => ({
      status: "ok",
      data: { ...mocks.book, status: status as typeof mocks.book.status },
    }));
  });

  it("opens the library with imported records separate from samples", async () => {
    render(() => <App />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Your library");
    expect(await screen.findByRole("article", { name: "Imported Novel" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your books" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sample excerpts" })).toBeInTheDocument();
    expect(screen.getByText(/short excerpts.*not saved/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(5);
  });

  it("offers the book read last, and the welcome only while the library is empty", async () => {
    const at = (updatedAt: number) => ({
      locator: "chapter:0",
      locatorVersion: 1,
      sentenceIndex: 0,
      updatedAt,
    });
    const base = { ...mocks.book, deletedAt: null };
    vi.mocked(commands.listBooks).mockResolvedValueOnce({
      status: "ok",
      data: [
        { ...base, id: 1, title: "Older", progress: at(2) },
        { ...base, id: 2, title: "Latest", progress: at(5) },
        { ...base, id: 3, title: "Done", progress: at(9), status: "finished" },
        { ...base, id: 4, title: "Gone", progress: at(8), available: false },
      ],
    });
    const first = render(() => <App />);
    const current = await screen.findByRole("region", { name: "Continue reading" });
    expect(within(current).getByRole("heading")).toHaveTextContent("Latest");
    expect(screen.queryByRole("region", { name: "Welcome" })).not.toBeInTheDocument();
    fireEvent.click(within(current).getByRole("button", { name: "Continue" }));
    await vi.waitFor(() => expect(mocks.readBook).toHaveBeenCalledWith(2, null));
    first.unmount();

    vi.mocked(commands.listBooks).mockResolvedValueOnce({ status: "ok", data: [] });
    render(() => <App />);
    const welcome = await screen.findByRole("region", { name: "Welcome" });
    expect(screen.queryByRole("region", { name: "Continue reading" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Your books" })).not.toBeInTheDocument();
    fireEvent.click(within(welcome).getByRole("button", { name: "Add books" }));
    expect(screen.getByRole("dialog", { name: "Add books" })).toBeInTheDocument();
  });

  it("explains read-only fallback and preserves a future PDF checkpoint while browsing", async () => {
    vi.mocked(commands.listBooks).mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          ...mocks.book,
          deletedAt: null,
          progress: { locator: "opaque", locatorVersion: 99, sentenceIndex: 1, updatedAt: 3 },
        },
      ],
    });
    render(() => <App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Imported Novel" }));
    expect(
      await screen.findByText(
        "You can read from the beginning here. Your saved PDF position will not change.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next sentence" }));
    expect(screen.getByRole("button", { name: "Second imported sentence." })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to library" }));
    await screen.findByRole("button", { name: "Open Imported Novel" });
    expect(mocks.setBookProgress).not.toHaveBeenCalled();
  });

  it("searches imported and sample books and shows empty states", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    const search = screen.getByRole("searchbox", { name: "Search library" });
    fireEvent.input(search, { target: { value: "Mary Shelley" } });
    expect(screen.getByRole("button", { name: "Open Frankenstein" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open Pride and Prejudice" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Imported Novel" })).not.toBeInTheDocument();

    fireEvent.input(search, { target: { value: "not a book" } });
    expect(screen.getByText("No books found")).toBeInTheDocument();
    expect(screen.getByText("No imported books found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(5);
  });

  it("switches library layouts and filters favorites without losing changes", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Add Frankenstein to favorites" }));
    fireEvent.click(screen.getByRole("button", { name: /Favorites/ }));
    expect(screen.getByRole("button", { name: "Open Frankenstein" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Remove Frankenstein from favorites" }));
    expect(screen.getByText("No favorites yet")).toBeInTheDocument();
  });

  it("opens a sample reader, selects sentences, changes theme, and returns to the library", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Open Pride and Prejudice" }));
    const reader = screen.getByRole("region", { name: "Book text" });
    const sentences = within(reader).getAllByRole("button");
    expect(sentences[0]).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sentences[1]);
    expect(sentences[1]).toHaveAttribute("aria-pressed", "true");
    expect(sentences[0]).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Next sentence" }));
    expect(sentences[2]).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    fireEvent.click(screen.getByRole("button", { name: "Sepia theme" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "sepia");
    expect(screen.getByRole("button", { name: "Play" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Back to library" }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Your library");
  });

  it("keeps imported PDF opening and sentence saving unchanged", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Open Imported Novel" }));

    expect(await screen.findByRole("heading", { name: "Chapter One" })).toBeInTheDocument();
    const text = screen.getByRole("region", { name: "Book text" });
    const sentences = within(text).getAllByRole("button");
    expect(sentences).toHaveLength(2);

    fireEvent.click(sentences[1]);
    await vi.waitFor(() =>
      expect(mocks.setBookProgress).toHaveBeenCalledWith(1, "chapter:0", 1, 1),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to library" }));
    expect(
      await screen.findByRole("heading", { name: "Your library", level: 1 }),
    ).toBeInTheDocument();
  });

  it("routes EPUBs to the structured reader and preserves sidebar navigation", async () => {
    mocks.listBooks.mockResolvedValueOnce({
      status: "ok",
      data: [{ ...mocks.book, format: "epub" as typeof mocks.book.format }],
    });
    render(() => <App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Imported Novel" }));
    expect(screen.getByRole("region", { name: "EPUB reader" })).toHaveTextContent(
      "Structured EPUB: Imported Novel",
    );
    expect(mocks.readBook).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Favorites/ }));
    expect(
      await screen.findByRole("heading", { name: "Your library", level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Favorites" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("collects IPC pages and keeps chapter navigation and global saved positions", async () => {
    mocks.readBook
      .mockResolvedValueOnce({ status: "ok", data: { ...mocks.content, nextCursor: "second" } })
      .mockResolvedValueOnce({
        status: "ok",
        data: {
          ...mocks.content,
          chapterIndex: 1,
          chapter: { title: "Chapter Two", paragraphs: ["Third imported sentence."] },
        },
      });
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Open Imported Novel" }));
    await screen.findByRole("heading", { name: "Chapter One" });
    expect(mocks.readBook.mock.calls).toEqual([
      [1, null],
      [1, "second"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    expect(await screen.findByRole("heading", { name: "Chapter Two" })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(mocks.setBookProgress).toHaveBeenCalledWith(1, "chapter:1", 1, 2),
    );
  });

  it("updates an imported book's favorite and reading status", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Add Imported Novel to favorites" }));
    expect(mocks.setBookFavorite).toHaveBeenCalledWith(1, true);
    expect(
      await screen.findByRole("button", { name: "Remove Imported Novel from favorites" }),
    ).toBeInTheDocument();

    const status = screen.getByRole("combobox", { name: "Status for Imported Novel" });
    fireEvent.change(status, { target: { value: "finished" } });
    expect(mocks.setBookStatus).toHaveBeenCalledWith(1, "finished");
    expect(status).toHaveValue("finished");
  });

  it("surfaces failed favorite and status writes", async () => {
    mocks.setBookFavorite.mockRejectedValueOnce({
      kind: "database",
      message: "favorite write failed",
    });
    mocks.setBookStatus.mockRejectedValueOnce({ kind: "database", message: "status write failed" });
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Add Imported Novel to favorites" }));
    expect(await screen.findByText(/favorite write failed/)).toBeInTheDocument();
    const status = screen.getByRole("combobox", { name: "Status for Imported Novel" });
    fireEvent.change(status, { target: { value: "finished" } });
    expect(await screen.findByText(/status write failed/)).toBeInTheDocument();
  });

  it("explains that import needs the desktop app in the browser preview", async () => {
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });
    fireEvent.click(screen.getByRole("button", { name: "Add books" }));
    const dialog = screen.getByRole("dialog", { name: "Add books" });
    expect(within(dialog).getByText(/import needs the desktop app/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Choose files" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Choose a folder" })).toBeDisabled();
    const closeButtons = within(dialog).getAllByRole("button", { name: "Close" });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows missing-file recovery without pretending the path is discovered", async () => {
    mocks.listBooks.mockResolvedValue({
      status: "ok",
      data: [{ ...mocks.book, available: false }],
    });
    render(() => <App />);
    expect(await screen.findByText("File missing from its last path")).toBeInTheDocument();
    expect(screen.getByText("Locate the same file to restore access.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Locate file" })).toBeInTheDocument();
  });

  it("operates the library controls with the keyboard alone", async () => {
    const user = userEvent.setup();
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });

    // Real tab-order traversal — no synthetic focus call — until the search box.
    const search = screen.getByRole("searchbox", { name: "Search library" });
    let reachedSearch = false;
    for (let step = 0; step < 20 && !reachedSearch; step += 1) {
      await user.tab();
      reachedSearch = document.activeElement === search;
    }
    expect(reachedSearch, "Tab must reach the library search input").toBe(true);
    expect(search).toHaveFocus();

    await user.keyboard("Mary Shelley");
    expect(screen.getByRole("button", { name: "Open Frankenstein" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open Pride and Prejudice" }),
    ).not.toBeInTheDocument();

    // No hits: the empty state exposes Clear search, which the keyboard also drives.
    await user.keyboard("zzz");
    expect(screen.getByText("No books found")).toBeInTheDocument();
    const clear = screen.getByRole("button", { name: "Clear search" });
    clear.focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(5);

    const listView = screen.getByRole("button", { name: "List view" });
    listView.focus();
    await user.keyboard("{Enter}");
    expect(listView).toHaveAttribute("aria-pressed", "true");

    const gridView = screen.getByRole("button", { name: "Grid view" });
    gridView.focus();
    await user.keyboard(" ");
    expect(gridView).toHaveAttribute("aria-pressed", "true");

    const favorites = screen.getByRole("button", { name: /Favorites/ });
    favorites.focus();
    await user.keyboard("{Enter}");
    expect(favorites).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /All books/ })).not.toHaveAttribute("aria-current");
    expect(screen.getByText("No favorites yet")).toBeInTheDocument();
  });

  it("operates the reader controls with the keyboard alone", async () => {
    const user = userEvent.setup();
    render(() => <App />);
    await screen.findByRole("article", { name: "Imported Novel" });

    const open = screen.getByRole("button", { name: "Open Pride and Prejudice" });
    open.focus();
    await user.keyboard("{Enter}");

    const reader = screen.getByRole("region", { name: "Book text" });
    const sentences = within(reader).getAllByRole("button");
    expect(sentences[0]).toHaveAttribute("aria-pressed", "true");
    sentences[1].focus();
    await user.keyboard("{Enter}");
    expect(sentences[1]).toHaveAttribute("aria-pressed", "true");
    expect(sentences[0]).toHaveAttribute("aria-pressed", "false");

    const next = screen.getByRole("button", { name: "Next sentence" });
    next.focus();
    await user.keyboard("{Enter}");
    expect(sentences[2]).toHaveAttribute("aria-pressed", "true");

    screen.getByRole("button", { name: "Appearance" }).focus();
    await user.keyboard("{Enter}");
    const light = screen.getByRole("button", { name: "Light theme" });
    light.focus();
    await user.keyboard("{Enter}");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const back = screen.getByRole("button", { name: "Back to library" });
    back.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Your library");
  });
});
