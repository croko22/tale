import { createRoot } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ isTauri: vi.fn(() => true) }));
vi.mock("@tauri-apps/api/core", () => tauri);

import { createBookImporter } from "./createBookImporter";

function fakeLibrary(picked: string[]) {
  return {
    pickBooks: vi.fn(async () => picked),
    pickBookFolder: vi.fn(async () => picked),
    expandDrop: vi.fn(async (_paths: string[]) => picked),
    importBooks: vi.fn(async () => {}),
    failImport: vi.fn(),
    resetImport: vi.fn(),
  };
}

function withImporter<T>(
  library: ReturnType<typeof fakeLibrary>,
  run: (importer: ReturnType<typeof createBookImporter>) => Promise<T>,
): Promise<T> {
  return createRoot((dispose) => run(createBookImporter(library)).finally(() => dispose()));
}

describe("createBookImporter", () => {
  beforeEach(() => {
    tauri.isTauri.mockReturnValue(true);
  });

  it("imports the path Rust picked and granted", async () => {
    const library = fakeLibrary(["/books/picked.epub"]);
    await withImporter(library, async (importer) => {
      await importer.chooseFiles();
      expect(library.pickBooks).toHaveBeenCalledTimes(1);
      expect(library.importBooks).toHaveBeenCalledWith(["/books/picked.epub"]);
      expect(library.failImport).not.toHaveBeenCalled();
    });
  });

  it("imports every book Rust found in a picked folder", async () => {
    const library = fakeLibrary(["/books/a.epub", "/books/series/b.pdf"]);
    await withImporter(library, async (importer) => {
      await importer.chooseFolder();
      expect(library.importBooks).toHaveBeenCalledWith(["/books/a.epub", "/books/series/b.pdf"]);
    });
  });

  it("imports a drop in the background, with its folders replaced by their books", async () => {
    const library = fakeLibrary(["/books/a.epub"]);
    await withImporter(library, async (importer) => {
      await importer.importDrop(["/books"]);
      expect(library.expandDrop).toHaveBeenCalledWith(["/books"]);
      expect(library.importBooks).toHaveBeenCalledWith(["/books/a.epub"]);
      expect(importer.showImport()).toBe(false);
    });
  });

  it("reports a dropped folder without books", async () => {
    const library = fakeLibrary([]);
    const failure = { kind: "validation", message: "no EPUB or PDF files were found" };
    library.expandDrop.mockRejectedValueOnce(failure);
    await withImporter(library, async (importer) => {
      await importer.importDrop(["/empty"]);
      expect(library.failImport).toHaveBeenCalledWith(failure);
      expect(library.importBooks).not.toHaveBeenCalled();
    });
  });

  it("does nothing when the dialog is cancelled", async () => {
    const library = fakeLibrary([]);
    await withImporter(library, async (importer) => {
      await importer.chooseFiles();
      expect(library.pickBooks).toHaveBeenCalledTimes(1);
      expect(library.importBooks).not.toHaveBeenCalled();
      expect(library.failImport).not.toHaveBeenCalled();
      expect(importer.showImport()).toBe(false);
    });
  });

  it("reports a failed pick as an import error", async () => {
    const library = fakeLibrary([]);
    const failure = { kind: "validation", message: "choose a file on this computer" };
    library.pickBooks.mockRejectedValueOnce(failure);
    await withImporter(library, async (importer) => {
      await importer.chooseFiles();
      expect(library.failImport).toHaveBeenCalledWith(failure);
      expect(library.importBooks).not.toHaveBeenCalled();
    });
  });

  it("explains that import needs the desktop app in the browser preview", async () => {
    tauri.isTauri.mockReturnValue(false);
    const library = fakeLibrary(["/books/picked.epub"]);
    await withImporter(library, async (importer) => {
      await importer.chooseFiles();
      expect(library.pickBooks).not.toHaveBeenCalled();
      expect(library.failImport).toHaveBeenCalledWith(
        "Import needs the desktop app. Run just dev to use the local library.",
      );
    });
  });
});
