import { isTauri } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import type { Library } from "../library";

/**
 * Owns the import dialog and forwards picked or dropped paths to the library,
 * which adds them in the background whether or not the dialog is open.
 *
 * The native dialogs run in Rust, which grants the chosen paths; `importBooks`
 * refuses any path Rust did not receive from a dialog or a drop on the window.
 */
export function createBookImporter(
  library: Pick<
    Library,
    "pickBooks" | "pickBookFolder" | "expandDrop" | "importBooks" | "failImport" | "resetImport"
  >,
) {
  const [showImport, setShowImport] = createSignal(false);
  const desktop = isTauri();

  async function importFrom(source: () => Promise<string[]>) {
    if (!desktop) {
      library.failImport("Import needs the desktop app. Run just dev to use the local library.");
      return;
    }
    try {
      const paths = await source();
      if (paths.length) await library.importBooks(paths);
    } catch (error) {
      library.failImport(error);
    }
  }

  const chooseFiles = () => importFrom(library.pickBooks);
  const chooseFolder = () => importFrom(library.pickBookFolder);
  const importDrop = (paths: string[]) => importFrom(() => library.expandDrop(paths));

  function openImport() {
    library.resetImport();
    setShowImport(true);
  }

  function closeImport() {
    setShowImport(false);
    // Closing after the result was read; a running import reports on its own.
    library.resetImport();
  }

  return { showImport, chooseFiles, chooseFolder, importDrop, openImport, closeImport };
}
