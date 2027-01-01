import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { Book_Serialize, BookPage_Serialize } from "./bindings";
import { createReader, type Reader, type ReaderGateway, splitSentences } from "./reader";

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
    status: "reading",
    addedAt: 1,
    updatedAt: 1,
    deletedAt: null,
    available: true,
    progress: null,
    ...overrides,
  };
}

function content() {
  return {
    bookId: 1,
    format: "epub",
    chapters: [
      { title: "Chapter One", paragraphs: ["First sentence. Second sentence."] },
      { title: "Chapter Two", paragraphs: ["Third sentence. Fourth sentence. Fifth sentence."] },
    ],
  };
}

function gateway(overrides: Partial<ReaderGateway> = {}): ReaderGateway {
  return {
    readBook: vi.fn(async (id, cursor) => ({
      bookId: id,
      format: "epub" as const,
      chapterIndex: cursor ? 1 : 0,
      chapter: content().chapters[cursor ? 1 : 0],
      nextCursor: cursor ? null : "second",
    })),
    flushProgress: vi.fn(async () => {}),
    saveProgress: vi.fn(async (_id, _locator, _version, sentenceIndex) =>
      book({
        progress: {
          locator: "chapter:0",
          locatorVersion: 1,
          sentenceIndex,
          updatedAt: 2,
        },
      }),
    ),
    ...overrides,
  };
}

function pdfGateway(overrides: Partial<ReaderGateway> = {}): ReaderGateway {
  return gateway({
    readBook: async (id) => ({
      bookId: id,
      format: "pdf",
      chapterIndex: 0,
      chapter: { title: "Page 1", paragraphs: ["One sentence. Two sentence."] },
      nextCursor: null,
    }),
    ...overrides,
  });
}

function withReader<T>(readerGateway: ReaderGateway, run: (reader: Reader) => Promise<T>) {
  return createRoot((dispose) => run(createReader(readerGateway)).finally(() => dispose()));
}

describe("reader", () => {
  it("can browse extracted PDF text without replacing a non-legacy checkpoint", async () => {
    const api = gateway({
      readBook: async (id) => ({
        bookId: id,
        format: "pdf",
        chapterIndex: 0,
        chapter: content().chapters[0],
        nextCursor: null,
      }),
    });
    await withReader(api, async (reader) => {
      await reader.open(
        book({
          format: "pdf",
          progress: {
            locator: "opaque newer PDF position",
            locatorVersion: 3,
            sentenceIndex: 1,
            updatedAt: 1,
          },
        }),
      );
      expect(reader.status()).toBe("ready");
      expect(reader.sentenceIndex()).toBe(0);
      reader.nextSentence();
      expect(reader.sentenceIndex()).toBe(1);
      await reader.close();
      expect(api.saveProgress).not.toHaveBeenCalled();
      expect(api.flushProgress).toHaveBeenCalledTimes(1);

      await reader.open(book({ id: 2, format: "pdf" }));
      reader.nextSentence();
      await reader.close();
      expect(api.saveProgress).toHaveBeenCalledTimes(1);
      expect(api.saveProgress).toHaveBeenCalledWith(2, "chapter:0", 1, 1);
    });
  });

  it("writes a PDF checkpoint through the ordered chain, flushes it, and keeps it on close", async () => {
    const calls: string[] = [];
    const saveProgress = vi.fn(async (id, locator, version, sentenceIndex) => {
      calls.push(`save:${id}:${locator}:${version}:${sentenceIndex}`);
      return book({ format: "pdf" });
    });
    const flushProgress = vi.fn(async () => {
      calls.push("flush");
    });
    await withReader(pdfGateway({ saveProgress, flushProgress }), async (reader) => {
      await reader.open(book({ format: "pdf" }));
      reader.claimPdfPosition();
      await reader.savePdfCheckpoint('{"kind":"pdf-text"}', 3, 2);
      expect(calls).toEqual(['save:1:{"kind":"pdf-text"}:3:2', "flush"]);

      await reader.close();
      expect(saveProgress).toHaveBeenCalledTimes(1);
      expect(flushProgress).toHaveBeenCalledTimes(2);
    });
  });

  it("refuses the legacy v1 write on close once the canvas owns the position", async () => {
    const saveProgress = vi.fn(async () => book({ format: "pdf" }));
    const flushProgress = vi.fn(async () => {});
    await withReader(pdfGateway({ saveProgress, flushProgress }), async (reader) => {
      await reader.open(book({ format: "pdf" }));
      reader.claimPdfPosition();
      reader.selectSentence(1);
      await reader.close();

      expect(saveProgress).not.toHaveBeenCalled();
      expect(flushProgress).toHaveBeenCalledTimes(1);
    });
  });

  it("returns legacy v1 ownership to the extracted-text reader when released", async () => {
    const saveProgress = vi.fn(async () => book({ format: "pdf" }));
    await withReader(pdfGateway({ saveProgress }), async (reader) => {
      await reader.open(book({ format: "pdf" }));
      reader.claimPdfPosition();
      reader.releasePdfPosition();
      reader.selectSentence(1);
      await reader.close();

      expect(saveProgress).toHaveBeenCalledTimes(1);
      expect(saveProgress).toHaveBeenCalledWith(1, "chapter:0", 1, 1);
    });
  });

  it("drops a queued PDF checkpoint when the reader closes first", async () => {
    const saveProgress = vi.fn(async () => book({ format: "pdf" }));
    const flushProgress = vi.fn(async () => {});
    await withReader(pdfGateway({ saveProgress, flushProgress }), async (reader) => {
      await reader.open(book({ format: "pdf" }));
      reader.claimPdfPosition();
      const pending = reader.savePdfCheckpoint('{"kind":"pdf-text"}', 3, 0);
      const closing = reader.close();
      await Promise.all([pending, closing]);

      expect(saveProgress).not.toHaveBeenCalled();
    });
  });

  it("reports a failed PDF checkpoint instead of treating it as saved", async () => {
    const saveProgress = vi.fn(async () => {
      throw { kind: "io", message: "disk full" };
    });
    const flushProgress = vi.fn(async () => {});
    await withReader(pdfGateway({ saveProgress, flushProgress }), async (reader) => {
      await reader.open(book({ format: "pdf" }));
      reader.claimPdfPosition();
      await reader.savePdfCheckpoint('{"kind":"pdf-text"}', 3, 0);

      expect(reader.error()).toBe("disk full");
      expect(flushProgress).not.toHaveBeenCalled();
    });
  });

  it("collects chapter pages before restoring global progress and saving chapter locators", async () => {
    const readBook = vi
      .fn()
      .mockResolvedValueOnce({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: content().chapters[0],
        nextCursor: "next",
      })
      .mockResolvedValueOnce({
        bookId: 1,
        format: "epub",
        chapterIndex: 1,
        chapter: content().chapters[1],
        nextCursor: "end",
      })
      .mockResolvedValueOnce({
        bookId: 1,
        format: "epub",
        chapterIndex: 2,
        chapter: null,
        nextCursor: null,
      });
    const saveProgress = vi.fn(async () => book());
    await withReader(gateway({ readBook, saveProgress }), async (reader) => {
      await reader.open(
        book({
          progress: { locator: "chapter:1", locatorVersion: 1, sentenceIndex: 99, updatedAt: 1 },
        }),
      );
      expect(reader.status()).toBe("ready");
      expect(readBook.mock.calls).toEqual([
        [1, null],
        [1, "next"],
        [1, "end"],
      ]);
      expect(reader.totalSentences()).toBe(5);
      expect(reader.sentenceIndex()).toBe(4);
      expect(reader.chapterSentenceOffset()).toBe(2);
      await reader.close();
      expect(saveProgress).toHaveBeenCalledWith(1, "chapter:1", 1, 4);
    });
  });

  it("ignores an older open of the same book including its remaining pages", async () => {
    let finish!: (value: unknown) => void;
    const readBook = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: { title: "New open", paragraphs: ["Current."] },
        nextCursor: null,
      });
    await withReader(gateway({ readBook }), async (reader) => {
      const old = reader.open(book());
      const current = reader.open(book());
      await current;
      finish({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: { title: "Stale", paragraphs: ["Old."] },
        nextCursor: "stale-next",
      });
      await old;
      expect(reader.status()).toBe("ready");
      expect(reader.chapter()?.title).toBe("New open");
      expect(readBook).toHaveBeenCalledTimes(2);
    });
  });

  it("reads the text of a begun book once, and only when it is asked for", async () => {
    const api = gateway();
    await createRoot(async (dispose) => {
      const reader = createReader(api);
      reader.begin(book({ format: "epub" }));
      expect(reader.book()?.id).toBe(1);
      expect(api.readBook).not.toHaveBeenCalled();

      await Promise.all([reader.loadText(), reader.loadText()]);
      expect(api.readBook).toHaveBeenCalledTimes(2);
      expect(reader.status()).toBe("ready");
      expect(reader.chapters()).toHaveLength(2);
      dispose();
    });
  });

  it("opens a document, segments it, and restores the saved sentence", () =>
    withReader(gateway(), async (reader) => {
      await reader.open(
        book({
          progress: {
            locator: "chapter:1",
            locatorVersion: 1,
            sentenceIndex: 3,
            updatedAt: 1,
          },
        }),
      );

      expect(reader.status()).toBe("ready");
      expect(reader.chapters().map((chapter) => chapter.title)).toEqual([
        "Chapter One",
        "Chapter Two",
      ]);
      expect(reader.totalSentences()).toBe(5);
      expect(reader.sentenceIndex()).toBe(3);
      expect(reader.chapterIndex()).toBe(1);
      expect(reader.chapterSentenceOffset()).toBe(1);
    }));

  it("rejects a mismatched continuation without exposing partial text or saving progress", async () => {
    const readBook = vi
      .fn()
      .mockResolvedValueOnce({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: content().chapters[0],
        nextCursor: "next",
      })
      .mockResolvedValueOnce({
        bookId: 2,
        format: "epub",
        chapterIndex: 1,
        chapter: content().chapters[1],
        nextCursor: null,
      });
    const saveProgress = vi.fn(async () => book());
    await withReader(gateway({ readBook, saveProgress }), async (reader) => {
      await reader.open(book());
      expect(reader.status()).toBe("error");
      expect(reader.error()).toBe("The book returned an invalid chapter continuation.");
      expect(reader.chapters()).toEqual([]);
      expect(reader.totalSentences()).toBe(0);
      expect(saveProgress).not.toHaveBeenCalled();
    });
  });

  it("does not let a pending close clear a reopened same-book session", async () => {
    let finish!: () => void;
    const flushProgress = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await withReader(gateway({ flushProgress }), async (reader) => {
      await reader.open(book());
      const closing = reader.close();
      // Starting a new open while closing must create a new reading session.
      await reader.open(book());
      await vi.waitFor(() => expect(flushProgress).toHaveBeenCalledOnce());
      finish();
      await closing;
      expect(reader.status()).toBe("ready");
      expect(reader.book()?.id).toBe(1);
      expect(reader.totalSentences()).toBe(5);
    });
  });

  it("keeps abbreviations and decimals in one sentence", () => {
    const sentences = splitSentences("Mr. Smith paid 3.14 for tea. Then he left.");
    expect(sentences).toEqual(["Mr. Smith paid 3.14 for tea.", "Then he left."]);
  });

  it("persists the selected position and avoids duplicate writes on close", async () => {
    const saveProgress = vi.fn(async () => book());
    await createRoot(async (dispose) => {
      const reader = createReader(gateway({ saveProgress }));
      await reader.open(book());
      reader.selectSentence(2);
      await reader.close();

      expect(saveProgress).toHaveBeenCalledTimes(1);
      expect(saveProgress).toHaveBeenCalledWith(1, "chapter:1", 1, 2);
      dispose();
    });
  });

  it("flushes the debounced position after the last save when closing", async () => {
    const calls: string[] = [];
    const saveProgress = vi.fn(async () => {
      calls.push("save");
      return book();
    });
    const flushProgress = vi.fn(async () => {
      calls.push("flush");
    });
    await createRoot(async (dispose) => {
      const reader = createReader(gateway({ saveProgress, flushProgress }));
      await reader.open(book());
      reader.selectSentence(3);
      await reader.close();

      expect(calls).toEqual(["save", "flush"]);
      dispose();
    });
  });

  it("flushes the previous book's position when switching books", async () => {
    const flushProgress = vi.fn(async () => {});
    await createRoot(async (dispose) => {
      const reader = createReader(gateway({ flushProgress }));
      await reader.open(book());
      reader.selectSentence(1);
      await reader.open(book({ id: 2, contentHash: "hash-2" }));

      expect(reader.book()?.id).toBe(2);
      await vi.waitFor(() => expect(flushProgress).toHaveBeenCalledTimes(1));
      dispose();
    });
  });

  it("clamps an out-of-range saved sentence", () =>
    withReader(gateway(), async (reader) => {
      await reader.open(
        book({
          progress: {
            locator: "chapter:9",
            locatorVersion: 1,
            sentenceIndex: 99,
            updatedAt: 1,
          },
        }),
      );
      expect(reader.sentenceIndex()).toBe(4);
      expect(reader.chapterIndex()).toBe(1);
    }));

  it("reports a missing file without leaving the reader stuck", () =>
    withReader(
      gateway({
        readBook: async () =>
          Promise.reject({
            kind: "document",
            message: "the file is no longer in its saved location",
          }),
      }),
      async (reader) => {
        await reader.open(book());
        expect(reader.status()).toBe("error");
        expect(reader.error()).toContain("no longer in its saved location");
        expect(reader.book()?.id).toBe(1);

        await reader.close();
        expect(reader.status()).toBe("closed");
        expect(reader.book()).toBeUndefined();
      },
    ));

  it("ignores a document response that arrives after the reader closed", () =>
    withReader(
      gateway({
        readBook: () =>
          new Promise<BookPage_Serialize>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  bookId: 1,
                  format: "epub",
                  chapterIndex: 0,
                  chapter: content().chapters[0],
                  nextCursor: null,
                }),
              0,
            );
          }),
      }),
      async (reader) => {
        const opening = reader.open(book());
        await reader.close();
        await opening;

        expect(reader.status()).toBe("closed");
        expect(reader.book()).toBeUndefined();
        expect(reader.chapters()).toHaveLength(0);
      },
    ));
});

describe("pagination regression probes", () => {
  it("restores a global index across abbreviation-safe chapters for both formats", async () => {
    for (const format of ["epub", "pdf"] as const) {
      const target = book({
        format,
        progress: { locator: "chapter:1", locatorVersion: 1, sentenceIndex: 2, updatedAt: 1 },
      });
      const readBook: ReaderGateway["readBook"] = async (id, cursor) => ({
        bookId: id,
        format,
        chapterIndex: cursor ? 1 : 0,
        chapter: {
          title: cursor ? "Last" : "First",
          paragraphs: cursor ? ["Last sentence."] : ["Mr. Smith measured 3.14. Next sentence."],
        },
        nextCursor: cursor ? null : "tail",
      });
      const saveProgress = vi.fn(async () => target);
      await withReader(gateway({ readBook, saveProgress }), async (reader) => {
        await reader.open(target);
        expect(reader.totalSentences()).toBe(3);
        expect(reader.sentenceIndex()).toBe(2);
        expect(reader.chapterIndex()).toBe(1);
        await reader.close();
        expect(saveProgress).toHaveBeenLastCalledWith(1, "chapter:1", 1, 2);
      });
    }
  });
  it("does not follow a stale continuation after closing and reopening the same book", async () => {
    let old!: (page: BookPage_Serialize) => void;
    const readBook = vi
      .fn<ReaderGateway["readBook"]>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            old = resolve;
          }),
      )
      .mockResolvedValueOnce({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: { title: "New", paragraphs: ["New sentence."] },
        nextCursor: null,
      });
    await withReader(gateway({ readBook }), async (reader) => {
      const stale = reader.open(book());
      await reader.close();
      await reader.open(book());
      old({
        bookId: 1,
        format: "epub",
        chapterIndex: 0,
        chapter: { title: "Stale", paragraphs: ["Old sentence."] },
        nextCursor: "must-not-follow",
      });
      await stale;
      expect(reader.chapter()?.title).toBe("New");
      expect(reader.status()).toBe("ready");
      expect(readBook).toHaveBeenCalledTimes(2);
    });
  });
});
