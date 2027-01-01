import { createMemo, createSignal } from "solid-js";
import { type Book_Serialize, type BookPage_Serialize, type Chapter, commands } from "./bindings";
import { errorMessage } from "./library";

/** One imported document section with its display sentences. */
export type ReaderChapter = {
  title: string;
  sentences: string[];
};

export type ReaderStatus = "closed" | "loading" | "ready" | "error";

/** The document commands the reader needs, with Tauri kept outside the module. */
export type ReaderGateway = {
  readBook: (id: number, cursor: string | null) => Promise<BookPage_Serialize>;
  saveProgress: (
    id: number,
    locator: string,
    locatorVersion: number,
    sentenceIndex: number,
  ) => Promise<Book_Serialize>;
  /** Writes the backend's pending (debounced) position now. */
  flushProgress: () => Promise<void>;
};

type CommandResult<T> = { status: "ok"; data: T } | { status: "error"; error: unknown };

async function unwrap<T>(result: Promise<CommandResult<T>>): Promise<T> {
  const outcome = await result;
  if (outcome.status === "error") throw outcome.error;
  return outcome.data;
}

const commandGateway: ReaderGateway = {
  readBook: (id, cursor) => unwrap(commands.readBook(id, cursor)),
  saveProgress: (id, locator, locatorVersion, sentenceIndex) =>
    unwrap(commands.setBookProgress(id, locator, locatorVersion, sentenceIndex)),
  flushProgress: async () => {
    await unwrap(commands.flushProgress());
  },
};

type SentenceSegmenter = {
  segment: (input: string) => Iterable<{ segment: string }>;
};

type SegmenterConstructor = new (
  locales?: string | string[],
  options?: { granularity: "sentence" },
) => SentenceSegmenter;

/**
 * Sentence-final words that Intl.Segmenter treats as a boundary even though
 * they usually introduce the real sentence end ("Mr. Smith", "Dr. Jones").
 */
const ABBREVIATIONS = new Set([
  "mr.",
  "mrs.",
  "ms.",
  "dr.",
  "prof.",
  "sr.",
  "jr.",
  "st.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "a.m.",
  "p.m.",
  "no.",
  "fig.",
  "vol.",
  "ch.",
  "cf.",
  "al.",
]);

function isAbbreviation(text: string): boolean {
  const word = text.trim().split(/\s+/).pop()?.toLowerCase() ?? "";
  return ABBREVIATIONS.has(word) || /^(?:[a-z]\.)+$/.test(word);
}

function mergeAbbreviations(parts: string[]): string[] {
  const merged: string[] = [];
  let pending = "";
  for (const part of parts) {
    const text = part.trim();
    if (!text) continue;
    pending = pending ? `${pending} ${text}` : text;
    if (isAbbreviation(pending)) continue;
    merged.push(pending);
    pending = "";
  }
  if (pending) merged.push(pending);
  return merged;
}

/**
 * Splits prose with the platform sentence segmenter so decimals such as
 * "3.14" do not create false sentence boundaries, then rejoins common
 * abbreviation boundaries such as "Mr." and initials.
 */
export function splitSentences(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;
  const parts = Segmenter
    ? Array.from(new Segmenter(undefined, { granularity: "sentence" }).segment(text), (part) =>
        part.segment.trim(),
      ).filter(Boolean)
    : text
        .split(/(?<=[.!?])\s+/)
        .map((sentence) => sentence.trim())
        .filter(Boolean);
  return mergeAbbreviations(parts);
}

function toChapters(chapters: Chapter[]): ReaderChapter[] {
  return chapters
    .map((chapter) => ({
      title: chapter.title,
      sentences: chapter.paragraphs.flatMap(splitSentences),
    }))
    .filter((chapter) => chapter.sentences.length > 0);
}

function chapterCount(chapters: ReaderChapter[]): number {
  return chapters.reduce((total, chapter) => total + chapter.sentences.length, 0);
}

/**
 * Owns one imported reading session: the loaded document, its sentence
 * segmentation, the stable saved position, and durable progress writes.
 * The library module remains the owner of the shelf and its selection.
 */
export function createReader(gateway: ReaderGateway = commandGateway) {
  const [book, setBook] = createSignal<Book_Serialize>();
  const [status, setStatus] = createSignal<ReaderStatus>("closed");
  const [error, setError] = createSignal<string>();
  const [chapters, setChapters] = createSignal<ReaderChapter[]>([]);
  const [sentenceIndex, setSentenceIndex] = createSignal(0);
  const [pdfClaimed, setPdfClaimed] = createSignal(false);
  let writeChain: Promise<void> = Promise.resolve();
  let savedPosition: { index?: number } = {};
  let generation = 0;
  let closing = false;
  let reading: Promise<void> | undefined;

  const totalSentences = createMemo(() => chapterCount(chapters()));
  // The extracted-text reader owns only the v1 global sentence index. A PDF
  // canvas renderer owns the same row instead, so it claims the position while
  // it is mounted; a PDF row that is already newer than v1 is never rewritten.
  const preservesPdfPosition = createMemo(() => {
    const current = book();
    if (current?.format !== "pdf") return false;
    return pdfClaimed() || (!!current.progress && current.progress.locatorVersion !== 1);
  });

  const chapterStarts = createMemo(() => {
    const starts: number[] = [];
    let next = 0;
    for (const chapter of chapters()) {
      starts.push(next);
      next += chapter.sentences.length;
    }
    return starts;
  });

  const chapterIndex = createMemo(() => {
    const starts = chapterStarts();
    let current = 0;
    for (let index = 0; index < starts.length; index += 1) {
      if (starts[index] <= sentenceIndex()) current = index;
    }
    return current;
  });

  const chapterStart = createMemo(() => chapterStarts()[chapterIndex()] ?? 0);
  const chapter = createMemo(() => chapters()[chapterIndex()]);
  const chapterSentenceOffset = createMemo(() => Math.max(0, sentenceIndex() - chapterStart()));

  function chapterFor(index: number): number {
    const starts = chapterStarts();
    let current = 0;
    for (let position = 0; position < starts.length; position += 1) {
      if (starts[position] <= index) current = position;
    }
    return current;
  }

  function persist(index: number): Promise<void> {
    const current = book();
    if (!current || preservesPdfPosition()) return Promise.resolve();
    const locator = `chapter:${chapterFor(index)}`;
    const session = generation;
    const saved = savedPosition;
    writeChain = writeChain.then(async () => {
      if (saved.index === index) return;
      try {
        await gateway.saveProgress(current.id, locator, 1, index);
        saved.index = index;
      } catch (cause) {
        if (generation === session) {
          setError(
            errorMessage(cause, "Your reading position could not be saved to the local library."),
          );
        }
      }
    });
    return writeChain;
  }

  /** Queues a flush of the backend's debounced write behind any pending save. */
  function flush(): Promise<void> {
    const current = book();
    const session = generation;
    writeChain = writeChain.then(async () => {
      try {
        await gateway.flushProgress();
      } catch (cause) {
        if (current && generation === session) {
          setError(
            errorMessage(cause, "Your reading position could not be saved to the local library."),
          );
        }
      }
    });
    return writeChain;
  }

  /**
   * Marks the mounted PDF canvas renderer as the owner of the saved position.
   *
   * While claimed, the extracted-text reader never writes its v1 chapter index,
   * so an automatic close cannot replace a newer PDF checkpoint.
   */
  function claimPdfPosition(): void {
    if (book()?.format !== "pdf") return;
    setPdfClaimed(true);
  }

  /** Gives the position back when the canvas yields to the extracted-text reader. */
  function releasePdfPosition(): void {
    setPdfClaimed(false);
  }

  /**
   * Queues one exact PDF checkpoint on the same ordered write chain as the
   * extracted-text reader, then flushes the backend's debounced write.
   *
   * The locator version is supplied by the caller so this module never
   * interprets the opaque PDF anchor. A queued intent is dropped when another
   * book session replaced this one, and a failure is reported instead of being
   * treated as saved.
   */
  function savePdfCheckpoint(
    locator: string,
    locatorVersion: number,
    sentenceIndex: number,
  ): Promise<void> {
    const current = book();
    if (current?.format !== "pdf") return Promise.resolve();
    const session = generation;
    writeChain = writeChain.then(async () => {
      if (generation !== session) return;
      try {
        await gateway.saveProgress(current.id, locator, locatorVersion, sentenceIndex);
        if (generation !== session) return;
        await gateway.flushProgress();
      } catch (cause) {
        if (generation === session) {
          setError(
            errorMessage(
              cause,
              "Your PDF reading position could not be saved to the local library.",
            ),
          );
        }
      }
    });
    return writeChain;
  }

  /**
   * Starts a session without reading the document. The PDF canvas needs the
   * extracted text only as a fallback or for an old saved position, and reading
   * every page of a long book would compete with showing the first one.
   */
  function begin(target: Book_Serialize): void {
    closing = false;
    ++generation;
    reading = undefined;
    const previous = book();
    if (previous && previous.id !== target.id) void flush();
    setBook(target);
    setStatus("loading");
    setError(undefined);
    setChapters([]);
    setSentenceIndex(0);
    setPdfClaimed(false);
    savedPosition = {};
  }

  /** Reads the text of the book opened with {@link begin}, once per session. */
  function loadText(): Promise<void> {
    const target = book();
    if (!target) return Promise.resolve();
    reading ??= readText(target, generation);
    return reading;
  }

  async function open(target: Book_Serialize): Promise<void> {
    if (book()?.id === target.id && status() === "ready" && !closing) return;
    begin(target);
    await loadText();
  }

  async function readText(target: Book_Serialize, session: number): Promise<void> {
    try {
      // IPC is chapter-bounded; collect before displaying to preserve the
      // existing reader UI and global sentence/progress semantics.
      const collected: Chapter[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await gateway.readBook(target.id, cursor);
        if (generation !== session) return;
        if (
          page.bookId !== target.id ||
          page.format !== target.format ||
          page.chapterIndex !== collected.length ||
          collected.length >= 1000 ||
          (!page.chapter && page.nextCursor !== null) ||
          (page.nextCursor !== null && seen.has(page.nextCursor))
        ) {
          throw new Error("The book returned an invalid chapter continuation.");
        }
        if (page.chapter) collected.push(page.chapter);
        cursor = page.nextCursor;
        if (cursor !== null) seen.add(cursor);
      } while (cursor !== null);
      const loaded = toChapters(collected);
      const total = chapterCount(loaded);
      if (total === 0) {
        throw new Error("The document does not contain readable text.");
      }
      setChapters(loaded);
      const saved = preservesPdfPosition() ? 0 : (target.progress?.sentenceIndex ?? 0);
      setSentenceIndex(Math.max(0, Math.min(saved, total - 1)));
      setStatus("ready");
    } catch (cause) {
      if (generation !== session) return;
      setStatus("error");
      setError(errorMessage(cause, "The book could not be opened. Its file may have moved."));
    }
  }

  async function close(): Promise<void> {
    closing = true;
    const session = ++generation;
    const current = book();
    if (current && status() === "ready") {
      await persist(sentenceIndex());
    }
    if (current) await flush();
    if (generation !== session) return;
    closing = false;
    setBook(undefined);
    setStatus("closed");
    setError(undefined);
    setChapters([]);
    setSentenceIndex(0);
  }

  function selectSentence(index: number): void {
    const total = totalSentences();
    if (total === 0) return;
    const next = Math.max(0, Math.min(index, total - 1));
    setSentenceIndex(next);
    void persist(next);
  }

  function previousSentence(): void {
    selectSentence(sentenceIndex() - 1);
  }

  function nextSentence(): void {
    selectSentence(sentenceIndex() + 1);
  }

  function previousChapter(): void {
    const index = chapterIndex();
    if (index === 0) return;
    selectSentence(chapterStarts()[index - 1] ?? 0);
  }

  function nextChapter(): void {
    const index = chapterIndex();
    const starts = chapterStarts();
    if (index >= starts.length - 1) return;
    selectSentence(starts[index + 1] ?? totalSentences() - 1);
  }

  return {
    book,
    status,
    error,
    chapters,
    chapter,
    chapterIndex,
    chapterStart,
    chapterSentenceOffset,
    sentenceIndex,
    totalSentences,
    preservesPdfPosition,
    begin,
    loadText,
    open,
    close,
    claimPdfPosition,
    releasePdfPosition,
    savePdfCheckpoint,
    selectSentence,
    previousSentence,
    nextSentence,
    previousChapter,
    nextChapter,
  };
}

export type Reader = ReturnType<typeof createReader>;
