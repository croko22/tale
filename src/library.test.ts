import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { Book_Serialize } from "./bindings";
import { createLibrary, errorMessage, type Library, type LibraryGateway } from "./library";
import { samples } from "./samples";

function book(overrides: Partial<Book_Serialize> = {}): Book_Serialize {
  return {
    id: 1,
    contentHash: "hash-1",
    format: "epub",
    path: "/books/one.epub",
    title: "Imported Novel",
    author: "Ada Lovelace",
    coverPath: null,
    favorite: false,
    status: "unread",
    addedAt: 1,
    updatedAt: 1,
    deletedAt: null,
    available: true,
    progress: null,
    ...overrides,
  };
}

function gateway(overrides: Partial<LibraryGateway> = {}): LibraryGateway {
  return {
    listBooks: vi.fn(async () => [book()]),
    pickBooks: vi.fn(async () => []),
    pickBookFolder: vi.fn(async () => []),
    expandDrop: vi.fn(async (paths) => paths),
    importBook: vi.fn(async () => book()),
    setBookFavorite: vi.fn(async (id, favorite) => book({ id, favorite })),
    setBookStatus: vi.fn(async (id, status) => book({ id, status })),
    trashBook: vi.fn(async (id) => book({ id, deletedAt: 5 })),
    restoreBook: vi.fn(async (id) => book({ id, deletedAt: null })),
    deleteBookPermanently: vi.fn(async () => undefined),
    ...overrides,
  };
}

function withLibrary<T>(
  libraryGateway: LibraryGateway,
  run: (library: Library) => Promise<T>,
): Promise<T> {
  return createRoot((dispose) => run(createLibrary(libraryGateway)).finally(() => dispose()));
}

describe("library", () => {
  it("filters and counts samples and imported books through one model", () =>
    withLibrary(gateway({ listBooks: async () => [book({ favorite: true })] }), async (library) => {
      await library.load();
      library.toggleSampleFavorite("pride");
      library.navigate("favorites");

      expect(library.visibleImported().map((entry) => entry.title)).toEqual(["Imported Novel"]);
      expect(library.visibleSamples().map((entry) => entry.id)).toEqual(["pride"]);
      expect(library.count("favorites")).toBe(2);
    }));

  it("searches imported and sample titles and authors together", () =>
    withLibrary(gateway(), async (library) => {
      await library.load();

      library.setQuery("mary shelley");
      expect(library.visibleSamples().map((entry) => entry.id)).toEqual(["frankenstein"]);
      expect(library.visibleImported()).toHaveLength(0);

      library.setQuery("lovelace");
      expect(library.visibleImported().map((entry) => entry.title)).toEqual(["Imported Novel"]);
      expect(library.visibleSamples()).toHaveLength(0);
    }));

  it("upserts reimported content and prepends new books", () =>
    withLibrary(
      gateway({
        listBooks: async () => [book()],
        importBook: vi
          .fn()
          .mockResolvedValueOnce(book({ title: "Renamed Import" }))
          .mockResolvedValueOnce(book({ id: 2, title: "Second Import" })),
      }),
      async (library) => {
        await library.load();

        await library.importBooks(["/books/renamed.epub"]);
        expect(library.imported().map((entry) => entry.title)).toEqual(["Renamed Import"]);
        expect(library.importState().message).toContain("Renamed Import");

        await library.importBooks(["/books/second.epub"]);
        expect(library.imported().map((entry) => entry.id)).toEqual([2, 1]);
      },
    ));

  it("imports every file of a drop and names the ones it could not add", () =>
    withLibrary(
      gateway({
        listBooks: async () => [],
        importBook: vi.fn(async (path) => {
          if (path.endsWith(".txt")) throw { kind: "validation", message: "not a book" };
          return path.endsWith("first.epub")
            ? book({ id: 1, title: "First" })
            : book({ id: 2, title: "Second" });
        }),
      }),
      async (library) => {
        await library.load();
        const done = library.importBooks(["/b/first.epub", "/b/notes.txt", "/b/second.pdf"]);
        expect(library.importState()).toEqual({
          busy: true,
          message: "Adding books… 0 of 3",
          progress: { done: 0, total: 3 },
        });
        await done;

        expect(library.imported().map((entry) => entry.title)).toEqual(["Second", "First"]);
        expect(library.importState()).toEqual({
          busy: false,
          message: "Imported 2 books.",
          error: "Could not add notes.txt: not a book",
        });
      },
    ));

  it("counts a book dropped twice once and reports a lone failure plainly", () =>
    withLibrary(gateway({ listBooks: async () => [] }), async (library) => {
      await library.importBooks(["/b/same.epub", "/b/copy.epub"]);
      expect(library.imported()).toHaveLength(1);
      expect(library.importState().message).toBe("“Imported Novel” is in your library.");
    }).then(() =>
      withLibrary(
        gateway({ importBook: async () => Promise.reject({ message: "not a book" }) }),
        async (library) => {
          await library.importBooks(["/b/notes.txt"]);
          expect(library.importState()).toEqual({ busy: false, error: "not a book" });
        },
      ),
    ));

  it("adds a few files side by side and lets later drops join the running import", () => {
    const pending = new Map<string, () => void>();
    const importBook = vi.fn(
      (path: string) =>
        new Promise<Book_Serialize>((resolve) => {
          pending.set(path, () => resolve(book({ id: Number(path), title: path })));
        }),
    );
    const finish = async (path: string) => {
      pending.get(path)?.();
      await new Promise((resolve) => setTimeout(resolve));
    };
    return withLibrary(gateway({ listBooks: async () => [], importBook }), async (library) => {
      const first = library.importBooks(["1", "2", "3", "4"]);
      expect(importBook.mock.calls).toEqual([["1"], ["2"], ["3"]]);
      await finish("2");
      expect(importBook).toHaveBeenLastCalledWith("4");
      // A finished book is on the shelf before the others are done.
      expect(library.imported().map((entry) => entry.id)).toEqual([2]);

      const second = library.importBooks(["5"]);
      library.resetImport();
      library.failImport({ message: "that folder is empty" });
      expect(library.importState().progress).toEqual({ done: 1, total: 5 });

      for (const path of ["1", "3", "4", "5"]) await finish(path);
      await Promise.all([first, second]);
      expect(library.importState()).toEqual({
        busy: false,
        message: "Imported 5 books.",
        error: "that folder is empty",
      });
    });
  });

  it("imports a file once when it is added again before its turn", () => {
    const pending = new Map<string, () => void>();
    const importBook = vi.fn(
      (path: string) =>
        new Promise<Book_Serialize>((resolve) => {
          pending.set(path, () => resolve(book({ id: Number(path), title: path })));
        }),
    );
    return withLibrary(gateway({ listBooks: async () => [], importBook }), async (library) => {
      const all = [
        library.importBooks(["1", "2", "3", "4"]),
        library.importBooks(["1", "2", "3", "4"]),
      ];
      expect(library.importState().progress).toEqual({ done: 0, total: 4 });
      for (const path of ["1", "2", "3", "4"]) {
        pending.get(path)?.();
        await new Promise((resolve) => setTimeout(resolve));
      }
      await Promise.all(all);
      expect(importBook).toHaveBeenCalledTimes(4);
      expect(library.importState()).toEqual({ busy: false, message: "Imported 4 books." });
    });
  });

  it("names a few failures and counts the rest", () =>
    withLibrary(
      gateway({ importBook: async () => Promise.reject({ message: "not a book" }) }),
      async (library) => {
        await library.importBooks(Array.from({ length: 8 }, (_, index) => `/b/${index}.pdf`));
        const lines = library.importState().error?.split("\n");
        expect(lines).toHaveLength(6);
        expect(lines?.[5]).toBe("Could not add 3 more files.");
      },
    ));

  it("keeps the shelf intact when a durable write fails", () =>
    withLibrary(
      gateway({
        setBookFavorite: async () => Promise.reject({ kind: "database", message: "write failed" }),
      }),
      async (library) => {
        await library.load();

        await library.toggleImportedFavorite(library.imported()[0]);

        expect(library.error()).toBe("Could not update the favorite. write failed");
        expect(library.imported()[0].favorite).toBe(false);
      },
    ));

  it("keeps trashed books out of the shelf until the trash view", () =>
    withLibrary(
      gateway({
        listBooks: async () => [book(), book({ id: 2, title: "Removed Novel", deletedAt: 3 })],
      }),
      async (library) => {
        await library.load();

        expect(library.activeImported().map((entry) => entry.title)).toEqual(["Imported Novel"]);
        expect(library.trashedImported().map((entry) => entry.title)).toEqual(["Removed Novel"]);
        expect(library.visibleImported().map((entry) => entry.title)).toEqual(["Imported Novel"]);
        expect(library.count("trash")).toBe(1);

        library.navigate("trash");
        expect(library.visibleImported().map((entry) => entry.title)).toEqual(["Removed Novel"]);
        expect(library.visibleSamples()).toHaveLength(0);
      },
    ));

  it("trashes, restores, and permanently deletes one record", () =>
    withLibrary(gateway(), async (library) => {
      await library.load();
      const active = library.imported()[0];

      await library.trashImported(active);
      expect(library.activeImported()).toHaveLength(0);
      expect(library.trashedImported()).toHaveLength(1);

      library.navigate("trash");
      await library.restoreImported(library.trashedImported()[0]);
      expect(library.trashedImported()).toHaveLength(0);
      expect(library.activeImported()).toHaveLength(1);

      await library.trashImported(library.activeImported()[0]);
      await library.deleteImportedPermanently(library.trashedImported()[0]);
      expect(library.imported()).toHaveLength(0);
    }));

  it("reports a failed trash write without dropping the book", () =>
    withLibrary(
      gateway({
        trashBook: async () => Promise.reject({ kind: "database", message: "write failed" }),
      }),
      async (library) => {
        await library.load();

        await library.trashImported(library.imported()[0]);

        expect(library.error()).toBe("Could not move the book to the trash. write failed");
        expect(library.imported()).toHaveLength(1);
      },
    ));

  it("reports an unavailable library when loading fails", () =>
    withLibrary(
      gateway({
        listBooks: async () => Promise.reject({ kind: "database", message: "no database" }),
      }),
      async (library) => {
        await library.load();

        expect(library.status()).toBe("unavailable");
        expect(library.error()).toBe("no database");
      },
    ));

  it("clamps sample positions and derives reading and completed filters", () =>
    withLibrary(gateway(), async (library) => {
      await library.load();
      library.openSample(samples[0]);
      expect(library.currentPosition()).toBe(0);

      library.selectSampleSentence(999);
      expect(library.currentPosition()).toBe(samples[0].sentences.length - 1);
      library.navigate("completed");
      expect(library.visibleSamples().map((entry) => entry.id)).toContain("pride");

      library.openSample(samples[0]);
      library.selectSampleSentence(-5);
      expect(library.currentPosition()).toBe(0);
      library.navigate("reading");
      expect(library.visibleSamples().map((entry) => entry.id)).toContain("pride");
    }));
});

describe("errorMessage", () => {
  it("reads the message of every backend error kind", () => {
    expect(errorMessage({ kind: "notFound", message: "book 9 was not found" })).toBe(
      "book 9 was not found",
    );
    expect(errorMessage({ kind: "internal", message: "task panicked" })).toBe("task panicked");
  });

  it("falls back when the error carries no message", () => {
    expect(errorMessage({ kind: "database" }, "fallback")).toBe("fallback");
    expect(errorMessage(undefined, "fallback")).toBe("fallback");
  });
});
