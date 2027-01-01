import { describe, expect, it, vi } from "vitest";
import type { Book_Serialize } from "../bindings";
import { encodePosition } from "./document";
import {
  type EpubGateway,
  EpubSession,
  type PageLayout,
  type PageState,
  type ReaderView,
} from "./session";

const book: Book_Serialize = {
  id: 1,
  contentHash: "hash",
  format: "epub",
  path: "book.epub",
  title: "Book",
  author: null,
  coverPath: null,
  favorite: false,
  status: "reading",
  addedAt: 1,
  updatedAt: 1,
  deletedAt: null,
  available: true,
  progress: null,
};
const first = { section: "one.xhtml", offset: 0, quote: "First. Second." };
const second = { section: "one.xhtml", offset: 7, quote: "Second." };
function setup(view?: ReaderView) {
  const save = vi.fn(
    async (_id: number, _locator: string, _version: number, _sentence: number) => undefined,
  );
  const flush = vi.fn(async () => undefined);
  const gateway: EpubGateway = { read: async () => [1], save, flush };
  let state: PageState = { page: 1, total: 2, chapter: 0, chapters: ["One"], anchor: first };
  const layout: PageLayout = {
    sources: () => [{ id: "one.xhtml", text: "First. Second.", images: 0 }],
    chunks: () => [
      { section: "one.xhtml", start: 0, end: 6, text: "First." },
      { section: "one.xhtml", start: 7, end: 14, text: "Second." },
    ],
    showChunk: (chunk) => {
      state = {
        ...state,
        anchor: { section: chunk.section, offset: chunk.start, quote: chunk.text },
      };
      return state;
    },
    open: async () => state,
    finish: async () => state,
    restore: (anchor) => {
      state = { ...state, anchor };
      return state;
    },
    turn: () => {
      state = { ...state, page: 2, anchor: second };
      return state;
    },
    chapter: () => state,
    reflow: async (_theme, _font, anchor) => {
      state = { ...state, page: 1, total: 3, anchor };
      return state;
    },
    destroy: vi.fn(),
  };
  return { save, flush, layout, session: new EpubSession(gateway, () => layout, view) };
}

describe("EPUB progress transaction", () => {
  it("never overwrites an active listening checkpoint with manual page browsing or reader close", async () => {
    const { session, save, flush } = setup();
    await session.open(book, "light", 18);
    session.setNarrating(true);
    await session.turn(1);
    await session.follow({ section: "one.xhtml", start: 0, end: 6, text: "First." });
    await session.close();
    expect(save).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledOnce();
  });
  it("saves the first visible source text automatically and flushes the latest page on close", async () => {
    const { session, save, flush } = setup();
    await session.open(book, "light", 18);
    await session.turn(1);
    await session.close();
    expect(save.mock.calls).toEqual([
      [1, encodePosition("hash", first), 2, 0],
      [1, encodePosition("hash", second), 2, 1],
    ]);
    expect(flush).toHaveBeenCalledOnce();
  });

  it("saves a turn made right before closing, without waiting for it", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    void session.turn(1);
    expect(session.snapshot()?.anchor).toEqual(second);
    await session.close();
    expect(save).toHaveBeenLastCalledWith(1, encodePosition("hash", second), 2, 1);
  });

  it("restores source text across reflow without overwriting it with the new page start", async () => {
    const { session, save } = setup();
    const progress = {
      locator: encodePosition("hash", second),
      locatorVersion: 2,
      sentenceIndex: 1,
      updatedAt: 1,
    };
    expect((await session.open({ ...book, progress }, "light", 18)).anchor).toEqual(second);
    expect((await session.reflow("dark", 24)).anchor).toEqual(second);
    await session.close();
    expect(save).not.toHaveBeenCalled();
  });

  it("preserves old or malformed progress without save calls, including on close", async () => {
    const { session, save } = setup();
    await expect(
      session.open(
        {
          ...book,
          progress: { locator: "chapter:0", locatorVersion: 1, sentenceIndex: 5, updatedAt: 1 },
        },
        "light",
        18,
      ),
    ).rejects.toThrow(/saved reading position/);
    await session.close();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps serialized save order and reports a failed save instead of claiming success", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    save.mockRejectedValueOnce(new Error("disk full"));
    await expect(session.turn(1)).rejects.toThrow("disk full");
    expect(session.snapshot()?.page).toBe(2);
    await session.close();
  });

  it("persists a clicked sentence as the v2 source position through the ordered write chain", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    save.mockClear();
    await session.requestSelect(second);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[1]).toBe(encodePosition("hash", { ...second, selected: true }));
    expect(save.mock.calls[0]?.[2]).toBe(2);
    expect(session.snapshot()?.anchor).toEqual({ ...second, selected: true });
  });

  it("keeps the active narration checkpoint when a sentence is selected while listening", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    save.mockClear();
    session.setNarrating(true);
    await session.followNarration({ section: "one.xhtml", start: 7, end: 14, text: "Second." });
    await session.requestSelect(first);
    expect(session.snapshot()?.anchor).toEqual(second);
    session.setNarrating(false);
    await session.close();
    expect(save.mock.lastCall?.[1]).toBe(encodePosition("hash", second));
  });

  it("writes two rapid sentence selections in click order", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    save.mockClear();
    const a = session.requestSelect(second);
    const b = session.requestSelect(first);
    await Promise.all([a, b]);
    expect(save.mock.calls.map((call) => call[1])).toEqual([
      encodePosition("hash", { ...second, selected: true }),
      encodePosition("hash", { ...first, selected: true }),
    ]);
    expect(session.snapshot()?.anchor).toEqual({ ...first, selected: true });
    await session.close();
  });

  it("drops the manual selection marker on a normal page turn", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    await session.requestSelect(first);
    save.mockClear();
    await session.turn(1);
    expect(save.mock.calls.map((call) => call[1])).toEqual([encodePosition("hash", second)]);
    expect(session.snapshot()?.anchor).toEqual(second);
  });

  it("moves the selection marker to the sentence of a later narration checkpoint", async () => {
    const { session, save } = setup();
    await session.open(book, "light", 18);
    await session.requestSelect(first);
    save.mockClear();
    await session.followNarration({ section: "one.xhtml", start: 7, end: 14, text: "Second." });
    expect(save.mock.calls.map((call) => call[1])).toEqual([
      encodePosition("hash", { ...second, selected: true }),
    ]);
    expect(session.snapshot()?.anchor).toEqual(second);
  });

  it("keeps a manual selection when a held narration claim reflows after it", async () => {
    const view: ReaderView = {
      showPage: vi.fn(),
      showBusy: vi.fn(),
      showError: vi.fn(),
      clearError: vi.fn(),
    };
    const { layout, session } = setup(view);
    const showChunk = vi.spyOn(layout, "showChunk");
    await session.open(book, "light", 18);
    await session.followNarration({ section: "one.xhtml", start: 7, end: 14, text: "Second." });
    expect(showChunk).toHaveBeenCalledTimes(1);
    await session.requestSelect(first);
    expect(session.snapshot()?.anchor).toEqual({ ...first, selected: true });
    // A paused held claim must not be re-applied over the newer manual position.
    await session.requestReflow(() => ({ theme: "dark", font: 20 }));
    expect(showChunk).toHaveBeenCalledTimes(1);
    expect(session.snapshot()?.anchor).toEqual({ ...first, selected: true });
  });

  it("keeps a manual page turn when a held narration claim reflows after it", async () => {
    const { layout, session } = orchestrated();
    await session.openReader(book, "light", 18);
    await session.followNarration({ section: "one.xhtml", start: 0, end: 6, text: "First." });
    expect(layout.showChunk).toHaveBeenCalledTimes(1);
    await session.requestTurn(1);
    expect(session.snapshot()?.anchor).toEqual(second);
    await session.requestReflow(() => ({ theme: "dark", font: 20 }));
    // The paused held claim must not be re-applied over the newer manual turn.
    expect(layout.showChunk).toHaveBeenCalledTimes(1);
    expect(session.snapshot()?.anchor).toEqual(second);
  });
});

function orchestrated() {
  const events: string[] = [];
  const view: ReaderView = {
    showPage: (state) => events.push(`page:${state.page}`),
    showBusy: (busy) => events.push(`busy:${busy}`),
    showError: () => events.push("error"),
    clearError: () => events.push("clear"),
  };
  const save = vi.fn(
    async (_id: number, _locator: string, _version: number, _sentence: number) => undefined,
  );
  const flush = vi.fn(async () => undefined);
  let hold = false;
  let release: () => void = () => {};
  let reflowHold: Promise<void> | undefined;
  let state: PageState = { page: 1, total: 3, chapter: 0, chapters: ["One"], anchor: first };
  let page = 1;
  const showChunk = vi.fn((chunk: { section: string; start: number; text: string }) => {
    state = {
      ...state,
      anchor: { section: chunk.section, offset: chunk.start, quote: chunk.text },
    };
    return state;
  });
  const chapter = vi.fn(() => state);
  const layout: PageLayout = {
    sources: () => [{ id: "one.xhtml", text: "First. Second.", images: 0 }],
    chunks: () => [
      { section: "one.xhtml", start: 0, end: 6, text: "First." },
      { section: "one.xhtml", start: 7, end: 14, text: "Second." },
    ],
    showChunk,
    open: async () => state,
    finish: async () => state,
    restore: () => state,
    turn: () => {
      page += 1;
      state = { ...state, page, anchor: second };
      return state;
    },
    chapter,
    reflow: async () => {
      if (reflowHold) await reflowHold;
      return state;
    },
    destroy: vi.fn(),
  };
  const gateway: EpubGateway = {
    read: async () => [1],
    save: async (...args) => {
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return save(...args);
    },
    flush,
  };
  return {
    events,
    layout,
    flush,
    save,
    session: new EpubSession(gateway, () => layout, view),
    holdSave() {
      hold = true;
      return () => {
        hold = false;
        release();
      };
    },
    holdReflow() {
      let open: () => void = () => {};
      reflowHold = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        reflowHold = undefined;
        open();
      };
    },
  };
}

async function settle() {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("EPUB reader intents", () => {
  it("saves a spoken sentence so reopening the book highlights it", async () => {
    const { save, session } = orchestrated();
    await session.openReader(book, "light", 18);
    const state = await session.follow({
      section: "one.xhtml",
      start: 7,
      end: 14,
      text: "Second.",
    });
    expect(JSON.parse(save.mock.lastCall?.[1] ?? "{}")).toMatchObject({
      offset: 7,
      selected: true,
    });
    // The spoken highlight already marks it now; the page itself stays unselected.
    expect(state.anchor.selected).toBeUndefined();
  });

  it("drops turns and chapters while saving but never drops the newest narration claim", async () => {
    const { events, layout, session, holdSave } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    const release = holdSave();
    const turning = session.requestTurn(1);
    await settle();
    await session.requestTurn(1);
    await session.requestChapter(1);
    const claimed = session.followNarration({
      section: "one.xhtml",
      start: 0,
      end: 6,
      text: "First.",
    });
    const latest = session.followNarration({
      section: "one.xhtml",
      start: 7,
      end: 14,
      text: "Second.",
    });
    expect(layout.showChunk).not.toHaveBeenCalled();
    expect(layout.chapter).not.toHaveBeenCalled();
    release();
    await turning;
    await claimed;
    await latest;
    await settle();
    expect(layout.showChunk).toHaveBeenCalledTimes(1);
    expect(layout.showChunk).toHaveBeenCalledWith({
      section: "one.xhtml",
      start: 7,
      end: 14,
      text: "Second.",
    });
    expect(events.filter((event) => event.startsWith("page:"))).toHaveLength(2);
  });

  it.each(["select", "turn", "chapter"] as const)(
    "keeps a newer narration claim behind a deferred manual %s",
    async (manual) => {
      const { session, layout, save, holdSave } = orchestrated();
      await session.openReader(book, "light", 18);

      const release = holdSave();
      const saving = session.requestSelect(second);
      await settle();
      const pending =
        manual === "select"
          ? session.requestSelect(first)
          : manual === "turn"
            ? session.requestTurn(1)
            : session.requestChapter(0);
      const chunk = { section: "one.xhtml", start: 7, end: 14, text: "Second." };
      const claimed = session.followNarration(chunk);
      expect(layout.showChunk).not.toHaveBeenCalled();

      release();
      await Promise.all([saving, pending, claimed]);

      expect(layout.showChunk).toHaveBeenCalledExactlyOnceWith(chunk);
      expect(session.snapshot()?.anchor).toEqual(second);
      const spoken = encodePosition("hash", { ...second, selected: true });
      expect(save).toHaveBeenLastCalledWith(1, spoken, 2, 1);
    },
  );

  it("re-applies the narration claim after repagination", async () => {
    const { layout, session } = orchestrated();
    await session.openReader(book, "light", 18);
    const chunk = { section: "one.xhtml", start: 7, end: 14, text: "Second." };
    await session.followNarration(chunk);
    expect(layout.showChunk).toHaveBeenCalledTimes(1);
    await session.requestReflow(() => ({ theme: "dark", font: 20 }));
    await settle();
    expect(layout.showChunk).toHaveBeenCalledTimes(2);
    expect(layout.showChunk).toHaveBeenLastCalledWith(chunk);
  });

  it("does not republish a claim the reflow already applied", async () => {
    const { layout, session, holdReflow } = orchestrated();
    await session.openReader(book, "light", 18);
    const release = holdReflow();
    const reflowing = session.requestReflow(() => ({ theme: "dark", font: 20 }));
    await settle();
    const claimed = session.followNarration({
      section: "one.xhtml",
      start: 7,
      end: 14,
      text: "Second.",
    });
    release();
    await reflowing;
    await claimed;
    await settle();
    expect(layout.showChunk).toHaveBeenCalledTimes(1);
  });

  it("ignores a claim that arrives after the reader closed", async () => {
    const { events, session } = orchestrated();
    await session.openReader(book, "light", 18);
    await session.requestClose();
    events.length = 0;
    await session.followNarration({ section: "one.xhtml", start: 7, end: 14, text: "Second." });
    await settle();
    expect(events.filter((event) => event === "error")).toEqual([]);
  });

  it("coalesces a reflow burst and reads settings when the newest revision runs", async () => {
    const { layout, session } = orchestrated();
    await session.openReader(book, "light", 18);
    const reflow = vi.spyOn(layout, "reflow");
    let font = 24;
    void session.requestReflow(() => ({ theme: "dark", font }));
    font = 30;
    void session.requestReflow(() => ({ theme: "dark", font }));
    await settle();
    expect(reflow).toHaveBeenCalledTimes(1);
    expect(reflow).toHaveBeenCalledWith("dark", 30, first);
  });

  it("publishes the advanced snapshot and error after a failed save, and the next turn clears it", async () => {
    const { events, save, session } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    save.mockRejectedValueOnce(new Error("disk full"));
    await session.requestTurn(1);
    expect(events).toEqual(["busy:true", "clear", "page:2", "error", "busy:false"]);
    await session.requestTurn(1);
    expect(events.slice(5, 7)).toEqual(["busy:true", "clear"]);
  });

  it("does not clear an error when a reflow succeeds", async () => {
    const { events, save, session } = orchestrated();
    await session.openReader(book, "light", 18);
    save.mockRejectedValueOnce(new Error("disk full"));
    await session.requestTurn(1);
    events.length = 0;
    await session.requestReflow(() => ({ theme: "dark", font: 24 }));
    expect(events).toEqual(["busy:true", "page:2", "busy:false"]);
  });

  it("closes after admitted work settles and suppresses publication once disposed", async () => {
    const { events, flush, layout, session, holdSave } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    let release = holdSave();
    const turn = session.requestTurn(1);
    await settle();
    const closing = session.requestClose();
    release();
    await Promise.all([turn, closing]);
    expect(flush).toHaveBeenCalledOnce();
    expect(layout.destroy).toHaveBeenCalledOnce();

    const second = orchestrated();
    await second.session.openReader(book, "light", 18);
    second.events.length = 0;
    release = second.holdSave();
    void second.session.requestTurn(1);
    await settle();
    second.session.dispose();
    release();
    await settle();
    expect(second.events).toEqual(["busy:true", "clear"]);
    expect(second.flush).toHaveBeenCalledOnce();
    expect(second.layout.destroy).toHaveBeenCalledOnce();
  });

  it("publishes busy and clear synchronously and queues a reflow while busy", async () => {
    const { events, session, holdSave } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    const release = holdSave();
    const turn = session.requestTurn(1);
    expect(events).toEqual(["busy:true", "clear"]);
    await settle();
    const reflow = session.requestReflow(() => ({ theme: "dark", font: 24 }));
    await settle();
    expect(events).toEqual(["busy:true", "clear"]);
    release();
    await Promise.all([turn, reflow]);
    expect(events).toEqual([
      "busy:true",
      "clear",
      "page:2",
      "busy:false",
      "busy:true",
      "page:2",
      "busy:false",
    ]);
  });

  it("lets a superseded running reflow update state without publishing its page", async () => {
    const { events, layout, session } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    const pending: Array<{ font: number; resolve(state: PageState): void }> = [];
    layout.reflow = (_theme, font) =>
      new Promise<PageState>((resolve) => {
        pending.push({ font, resolve });
      });
    let font = 24;
    const older = session.requestReflow(() => ({ theme: "dark", font }));
    await settle();
    font = 30;
    const newer = session.requestReflow(() => ({ theme: "dark", font }));
    await settle();
    pending[0].resolve({ page: 4, total: 9, chapter: 1, chapters: ["One"], anchor: second });
    await older;
    expect(session.snapshot()?.page).toBe(4);
    expect(events).not.toContain("page:4");
    await settle();
    expect(pending[1].font).toBe(30);
    pending[1].resolve({ page: 2, total: 9, chapter: 0, chapters: ["One"], anchor: first });
    await newer;
    expect(events[events.length - 2]).toBe("page:2");
  });

  it("publishes the error and no page when a reflow fails", async () => {
    const { events, layout, session } = orchestrated();
    await session.openReader(book, "light", 18);
    events.length = 0;
    let reject: (cause: unknown) => void = () => {};
    layout.reflow = () =>
      new Promise<PageState>((_resolve, fail) => {
        reject = fail;
      });
    const pending = session.requestReflow(() => ({ theme: "dark", font: 24 }));
    await settle();
    reject(new Error("layout failed"));
    await pending;
    expect(events).toEqual(["busy:true", "error", "busy:false"]);
    expect(session.snapshot()?.page).toBe(1);
  });

  /** Holds the background load of the sections after the first page. */
  function holdRest(layout: PageLayout) {
    const whole = layout.finish;
    let settleRest: { release(): void; fail(cause: Error): void } | undefined;
    layout.finish = async () => {
      await new Promise<void>((resolve, reject) => {
        settleRest = { release: resolve, fail: reject };
      });
      return whole();
    };
    return {
      release: () => settleRest?.release(),
      fail: (cause: Error) => settleRest?.fail(cause),
    };
  }

  it("shows the first page and turns pages while the rest of the book loads", async () => {
    const { events, layout, save, session } = orchestrated();
    const rest = holdRest(layout);
    const opened = session.openReader(book, "light", 18);
    await settle();
    expect(events).toEqual(["page:1", "busy:false"]);
    // An incomplete list would make playback start at the wrong sentence.
    expect(session.chunks()).toEqual([]);

    await session.requestTurn(1);
    expect(events).toContain("page:2");
    expect(save).not.toHaveBeenCalled();

    rest.release();
    const state = await opened;
    expect(state.anchor).toEqual(second);
    expect(session.chunks()).toHaveLength(2);
    expect(save.mock.calls).toEqual([[1, encodePosition("hash", second), 2, 1]]);
  });

  it("opens at the section of the saved place", async () => {
    const { layout, session } = orchestrated();
    const open = vi.spyOn(layout, "open");
    const locator = encodePosition("hash", second);
    const progress = { locator, locatorVersion: 2, sentenceIndex: 1, updatedAt: 1 };
    await session.openReader({ ...book, progress }, "light", 18);
    expect(open).toHaveBeenCalledWith([1], "light", 18, "one.xhtml");
  });

  it("saves a page turned before the book was whole when the reader closes at once", async () => {
    const { flush, layout, save, session } = orchestrated();
    const rest = holdRest(layout);
    const opened = session.openReader(book, "light", 18);
    await settle();
    await session.requestTurn(1);
    const closing = session.requestClose();
    await settle();
    expect(flush).not.toHaveBeenCalled();
    rest.release();
    await Promise.all([opened, closing]);
    expect(save.mock.calls).toEqual([[1, encodePosition("hash", second), 2, 1]]);
    expect(flush).toHaveBeenCalledOnce();
  });

  it("closes without waiting for the rest when the reader did not move", async () => {
    const { events, flush, layout, save, session } = orchestrated();
    const rest = holdRest(layout);
    const opened = session.openReader(book, "light", 18).catch((cause: Error) => cause.message);
    await settle();
    await session.requestClose();
    expect(flush).toHaveBeenCalledOnce();
    expect(layout.destroy).toHaveBeenCalledOnce();
    rest.release();
    expect(await opened).toMatch(/closed while opening/);
    expect(events).not.toContain("error");
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the shown page readable and saves nothing when a later section fails", async () => {
    const { events, layout, save, session } = orchestrated();
    const rest = holdRest(layout);
    const opened = session.openReader(book, "light", 18).catch((cause: Error) => cause.message);
    await settle();
    rest.fail(new Error("The EPUB section did not load."));
    expect(await opened).toMatch(/place is not being saved/);
    expect(events).toEqual(["page:1", "busy:false", "error"]);
    events.length = 0;
    await session.requestTurn(1);
    // The notice outlives the turn, because the new place is not saved either.
    expect(events).toEqual(["busy:true", "clear", "error", "page:2", "busy:false"]);
    await session.requestClose();
    expect(save).not.toHaveBeenCalled();
  });

  it("saves later turns when closing failed while the book was still loading", async () => {
    const { flush, layout, save, session } = orchestrated();
    const rest = holdRest(layout);
    const opened = session.openReader(book, "light", 18).catch((cause: Error) => cause);
    await settle();
    flush.mockRejectedValueOnce(new Error("disk full"));
    await expect(session.requestClose()).rejects.toThrow("disk full");
    rest.release();
    await opened;
    await session.requestTurn(1);
    await session.requestClose();
    expect(save).toHaveBeenLastCalledWith(1, encodePosition("hash", second), 2, 1);
  });

  it("dispose suppresses publication and swallows teardown rejection", async () => {
    const rejections: unknown[] = [];
    const listener = (cause: unknown) => rejections.push(cause);
    process.on("unhandledRejection", listener);
    const { events, flush, layout, session, holdSave } = orchestrated();
    layout.destroy = vi.fn(async () => {
      throw new Error("destroy failed");
    });
    await session.openReader(book, "light", 18);
    const release = holdSave();
    const turn = session.requestTurn(1);
    await settle();
    events.length = 0;
    session.dispose();
    expect(events).toEqual([]);
    release();
    await turn;
    await settle();
    expect(events).toEqual([]);
    expect(flush).toHaveBeenCalledOnce();
    expect(layout.destroy).toHaveBeenCalledOnce();
    expect(rejections).toEqual([]);
    process.off("unhandledRejection", listener);
  });
});
