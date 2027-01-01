import type { Book_Serialize, BookPage_Serialize, Chapter } from "../bindings";
import type { ReaderGateway } from "../reader";

/** Title of the fixture book, kept distinctive for the production-exclusion check. */
export const GALLERY_FIXTURE_TITLE = "Gallery Fixture Book";

/** Content hash marker, greppable in `dist` to prove fixtures never ship. */
export const GALLERY_FIXTURE_MARKER = "tale-gallery-fixture";

export type GalleryFixtureState = "loading" | "ready" | "selected" | "chapter-last" | "error";

export type GalleryFixture = {
  state: GalleryFixtureState;
  label: string;
  hint: string;
  book: Book_Serialize;
  gateway: ReaderGateway;
};

/** 3 chapters x 4 sentences; starts in [0, 4, 8], total 12, last index 11. */
const fixtureChapters: Chapter[] = [
  {
    title: "Chapter One",
    paragraphs: [
      "The fixture opens on a quiet morning.",
      "Light spills across the reading room. A kettle hums in the corner.",
      "Pages turn on their own.",
    ],
  },
  {
    title: "Chapter Two",
    paragraphs: [
      "Chapter two begins with a settled reader.",
      "One highlighted line waits to be inspected. The rest wait their turn.",
      "Both chapter buttons stay enabled here.",
    ],
  },
  {
    title: "Chapter Three",
    paragraphs: [
      "The final chapter starts without drama.",
      "Only a couple of sentences remain. The navigation runs out here.",
      "The last fixture sentence closes the book.",
    ],
  },
];

function fixtureProgress(state: GalleryFixtureState): Book_Serialize["progress"] {
  if (state === "selected") {
    return { locator: "chapter:1", locatorVersion: 1, sentenceIndex: 5, updatedAt: 2 };
  }
  if (state === "chapter-last") {
    return { locator: "chapter:2", locatorVersion: 1, sentenceIndex: 11, updatedAt: 2 };
  }
  return null;
}

function fixtureBook(state: GalleryFixtureState): Book_Serialize {
  return {
    id: 1,
    contentHash: GALLERY_FIXTURE_MARKER,
    format: "epub",
    path: "/fixtures/gallery.epub",
    title: GALLERY_FIXTURE_TITLE,
    author: "Fixture Author",
    coverPath: null,
    favorite: false,
    status: "reading",
    addedAt: 1,
    updatedAt: 2,
    deletedAt: null,
    available: true,
    progress: fixtureProgress(state),
  };
}

function fixturePage(id: number, chapterIndex: number): BookPage_Serialize {
  const last = fixtureChapters.length - 1;
  return {
    bookId: id,
    format: "epub",
    chapterIndex,
    chapter: fixtureChapters[chapterIndex] ?? null,
    nextCursor: chapterIndex < last ? String(chapterIndex + 1) : null,
  };
}

function fixtureGateway(state: GalleryFixtureState): ReaderGateway {
  return {
    readBook: (id, cursor) => {
      if (state === "error") {
        return Promise.reject({
          kind: "document",
          message: "The fixture document is unavailable.",
        });
      }
      if (state === "loading") {
        return new Promise<BookPage_Serialize>(() => {
          // Intentionally never resolves: the loading state must stay stable.
        });
      }
      return Promise.resolve(fixturePage(id, cursor === null ? 0 : Number(cursor)));
    },
    saveProgress: (_id, _locator, _version, sentenceIndex) =>
      Promise.resolve({
        ...fixtureBook(state),
        progress: { locator: "chapter:0", locatorVersion: 1, sentenceIndex, updatedAt: 3 },
      }),
    flushProgress: () => Promise.resolve(),
  };
}

/**
 * Deterministic fixture set for the dev-only reader gallery (`?gallery`).
 *
 * Every call returns fresh objects: each preview injects its own gateway, the
 * reader never touches Tauri (no command gateway involved), and reopening a
 * fixture after `close()` restores its initial state because saved progress is
 * ignored instead of persisted.
 */
export function galleryFixtures(): GalleryFixture[] {
  return [
    {
      state: "loading",
      label: "Loading",
      hint: "The document request never resolves; the reader stays in its loading state.",
      book: fixtureBook("loading"),
      gateway: fixtureGateway("loading"),
    },
    {
      state: "ready",
      label: "Ready at the start",
      hint: "Fresh open on the first sentence: previous sentence and previous chapter are disabled.",
      book: fixtureBook("ready"),
      gateway: fixtureGateway("ready"),
    },
    {
      state: "selected",
      label: "Selected sentence",
      hint: "Opens on a saved sentence in chapter two; both chapter buttons are enabled.",
      book: fixtureBook("selected"),
      gateway: fixtureGateway("selected"),
    },
    {
      state: "chapter-last",
      label: "Last chapter boundary",
      hint: "Opens on the final sentence: next sentence and next chapter are disabled.",
      book: fixtureBook("chapter-last"),
      gateway: fixtureGateway("chapter-last"),
    },
    {
      state: "error",
      label: "Error",
      hint: "The document request rejects; the error panel shows the gateway message.",
      book: fixtureBook("error"),
      gateway: fixtureGateway("error"),
    },
  ];
}
