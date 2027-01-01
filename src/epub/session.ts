import type { PlaybackChunk } from "../audio/chunks";
import type { PageText } from "../audio/visible-page";
import type { Book_Serialize, Theme } from "../bindings";
import { splitSentences } from "../reader";
import {
  decodePosition,
  encodePosition,
  type SourceSection,
  savedSection,
  type TextAnchor,
} from "./document";

export type PageState = {
  page: number;
  total: number;
  chapter: number;
  chapters: string[];
  anchor: TextAnchor;
  /** Source text on the page, whatever sentence the anchor names. */
  text?: PageText;
  /** Other sections are still loading, so page and chapter numbers are not final. */
  partial?: true;
};
export interface PageLayout {
  sources(): SourceSection[];
  chunks(): PlaybackChunk[];
  showChunk(chunk: PlaybackChunk): PageState;
  /** Shows the first page of `section`, or of the book, before the rest has loaded. */
  open(
    bytes: number[] | ArrayBuffer,
    theme: Theme,
    font: number,
    section?: string,
  ): Promise<PageState>;
  /** Loads the rest of the book without moving the shown page. */
  finish(): Promise<PageState>;
  restore(anchor: TextAnchor): PageState;
  turn(delta: number): PageState | Promise<PageState>;
  chapter(index: number): PageState;
  reflow(theme: Theme, font: number, anchor: TextAnchor): Promise<PageState>;
  destroy(): void | Promise<void>;
}
export type EpubGateway = {
  read(id: number): Promise<number[] | ArrayBuffer>;
  save(id: number, locator: string, version: number, sentence: number): Promise<unknown>;
  flush(): Promise<void>;
};

/** Reader appearance read when a queued reflow actually runs. */
export type ReaderSettings = { theme: Theme; font: number };

/** Rendering outputs of an orchestrated reader intent. */
export interface ReaderView {
  showPage(state: PageState): void;
  showBusy(busy: boolean): void;
  showError(cause: unknown): void;
  clearError(): void;
}

/**
 * Owns one open transaction; rendering and measurement cannot save progress.
 *
 * Two interfaces share this implementation. `open`, `turn`, `chapter`, `follow`,
 * `reflow`, and `close` are transaction primitives: they run immediately and
 * callers may overlap them. The `request*` methods are the reader-intent
 * protocol: they admit one view operation at a time, keep layout work in
 * display order, coalesce reflow, and publish through {@link ReaderView}.
 */
export class EpubSession {
  private book?: Book_Serialize;
  private layout?: PageLayout;
  private state?: PageState;
  private ready = false;
  /** Every section is loaded; a position can only be saved from then on. */
  private whole = false;
  /** The reader moved before the book was whole, so its position is not saved yet. */
  private unsaved = false;
  private completing: Promise<void> = Promise.resolve();
  /** Why the book never became whole; shown for as long as nothing can be saved. */
  private incomplete?: Error;
  private generation = 0;
  private writes: Promise<unknown> = Promise.resolve();
  private saved = "";
  private closing?: Promise<void>;
  private narrating = false;
  private claim?: PlaybackChunk;
  private claimRevision = 0;
  private appliedClaim = 0;
  private order: Promise<void> = Promise.resolve();
  private revision = 0;
  private busy = true;
  private disposed = false;

  constructor(
    private gateway: EpubGateway,
    private makeLayout: () => PageLayout,
    private view?: ReaderView,
  ) {}

  snapshot(): PageState | undefined {
    return this.state;
  }

  /**
   * Whether narration currently owns the reading checkpoint for the open book.
   * The caller derives this from actual playback (preparing, buffering or
   * playing), never from a merely attached or paused controller.
   */
  setNarrating(active: boolean): void {
    this.narrating = active;
  }

  /**
   * Manual movement supersedes a speech claim that is no longer speaking. It
   * cancels pending claim tasks and stops repagination from re-applying the
   * held chunk over the newer manual position.
   */
  private dropClaim(admittedClaim: number): void {
    // A deferred manual intent cannot invalidate a later narration intent.
    if (this.narrating || admittedClaim !== this.claimRevision) return;
    this.claim = undefined;
    this.claimRevision += 1;
    this.appliedClaim = this.claimRevision;
  }

  /** Resolves with the whole book open; `onFirstPage` runs as soon as one page shows. */
  async open(
    book: Book_Serialize,
    theme: Theme,
    font: number,
    onFirstPage?: (state: PageState) => void,
  ): Promise<PageState> {
    const generation = ++this.generation;
    this.book = book;
    this.ready = false;
    this.whole = false;
    this.unsaved = false;
    this.incomplete = undefined;
    this.claim = undefined;
    this.claimRevision += 1;
    this.appliedClaim = this.claimRevision;
    const layout = this.makeLayout();
    this.layout = layout;
    try {
      const bytes = await this.gateway.read(book.id);
      if (generation !== this.generation) throw new Error("Reader closed while opening.");
      let state = await layout.open(bytes, theme, font, savedSection(book.progress?.locator));
      if (generation !== this.generation) throw new Error("Reader closed while opening.");
      if (book.progress) {
        const anchor = decodePosition(
          book.progress.locator,
          book.progress.locatorVersion,
          book.contentHash,
          layout.sources(),
        );
        state = layout.restore(anchor);
        this.saved = encodePosition(book.contentHash, anchor);
      }
      this.state = state;
      this.ready = true;
    } catch (error) {
      this.ready = false;
      await layout.destroy();
      throw error;
    }
    onFirstPage?.(this.state);
    // A section that fails here leaves the loaded pages readable; nothing is saved.
    const completing = this.complete(layout, generation);
    this.completing = completing.catch(() => undefined);
    await completing;
    if (!book.progress || this.unsaved) await this.persist(this.state);
    return this.state;
  }

  private async complete(layout: PageLayout, generation: number): Promise<void> {
    let state: PageState;
    try {
      state = await layout.finish();
    } catch (cause) {
      if (generation === this.generation)
        this.incomplete = new Error(
          "Part of this book could not be loaded, so your place is not being saved. Close the book and open it again.",
        );
      throw this.incomplete ?? cause;
    }
    // Recorded even during a close: if that fails, the open book can still save.
    if (layout === this.layout) {
      this.whole = true;
      // Keep a sentence selected meanwhile; only the numbers changed.
      this.state = { ...state, anchor: this.state?.anchor ?? state.anchor };
    }
    if (generation !== this.generation) throw new Error("Reader closed while opening.");
  }

  private persist(state: PageState): Promise<void> {
    const book = this.book;
    const sources = this.layout?.sources();
    if (!this.ready || !book || !sources || this.narrating) return Promise.resolve();
    if (!this.whole) {
      // The sentence number counts every section before this one.
      this.unsaved = true;
      return Promise.resolve();
    }
    const locator = encodePosition(book.contentHash, state.anchor);
    const sectionIndex = sources.findIndex((source) => source.id === state.anchor.section);
    const sentence =
      sources
        .slice(0, sectionIndex)
        .reduce((sum, source) => sum + splitSentences(source.text).length, 0) +
      Math.max(
        0,
        splitSentences((sources[sectionIndex]?.text ?? "").slice(0, state.anchor.offset + 1))
          .length - 1,
      );
    const write = this.writes
      .catch(() => undefined)
      .then(async () => {
        if (locator === this.saved || this.narrating) return;
        await this.gateway.save(book.id, locator, 2, sentence);
        this.saved = locator;
      });
    this.writes = write;
    return write;
  }

  /** Follows narration to the chunk that actually started playing. */
  async follow(chunk: PlaybackChunk): Promise<PageState> {
    if (!this.ready || !this.layout) throw new Error("The book is not ready.");
    this.state = this.layout.showChunk(chunk);
    // Saved as the selected sentence, so reopening the book highlights it.
    const { anchor } = this.state;
    await this.persist({ ...this.state, anchor: { ...anchor, selected: true } });
    return this.state;
  }

  /**
   * Records the newest spoken chunk. Unlike a page turn this is a state claim:
   * it lands after admitted work instead of being dropped while busy, and a
   * burst coalesces onto the newest revision.
   */
  followNarration(chunk: PlaybackChunk): Promise<void> {
    const revision = ++this.claimRevision;
    this.claim = chunk;
    const pending = this.order
      .catch(() => undefined)
      .then(async () => {
        // A closed or disposed reader has no page to publish; a late claim is
        // stale state, not an error. Already-applied revisions skip republishing.
        if (this.disposed || !this.ready) return;
        if (revision !== this.claimRevision || revision === this.appliedClaim) return;
        try {
          const state = await this.follow(chunk);
          if (!this.disposed && revision === this.claimRevision) {
            this.appliedClaim = revision;
            this.view?.showPage(state);
          }
        } catch (cause) {
          if (!this.disposed) this.view?.showError(cause);
        }
      });
    this.order = pending;
    return pending;
  }

  async turn(delta: number): Promise<PageState> {
    if (!this.ready || !this.layout) throw new Error("The book is not ready.");
    const turned = this.layout.turn(delta);
    // A loaded page is current before this returns, so closing next saves it.
    this.state = turned instanceof Promise ? await turned : turned;
    await this.persist(this.state);
    return this.state;
  }

  async chapter(index: number): Promise<PageState> {
    if (!this.ready || !this.layout) throw new Error("The book is not ready.");
    this.state = this.layout.chapter(index);
    await this.persist(this.state);
    return this.state;
  }

  async reflow(theme: Theme, font: number): Promise<PageState> {
    if (!this.ready || !this.layout || !this.state) throw new Error("The book is not ready.");
    const generation = this.generation;
    const state = await this.layout.reflow(theme, font, this.state.anchor);
    if (generation !== this.generation) throw new Error("Reader closed during layout.");
    this.state = state;
    return state;
  }

  /** Chunks of the open book, empty before it is ready. */
  chunks(): PlaybackChunk[] {
    return this.whole ? (this.layout?.chunks() ?? []) : [];
  }

  /**
   * Opens the book and publishes the first page, then the whole book, or the
   * failure. Resolves once it is whole so the caller can wire narration.
   */
  async openReader(book: Book_Serialize, theme: Theme, font: number): Promise<PageState> {
    let shown = false;
    try {
      const state = await this.open(book, theme, font, (first) => {
        shown = true;
        if (this.disposed) return;
        this.view?.showPage(first);
        this.setBusy(false);
      });
      if (!this.disposed) this.view?.showPage(state);
      return state;
    } catch (cause) {
      // Leaving while the book loads ends it on purpose; that is not a failure.
      if (!this.disposed && !this.closing) {
        this.view?.showError(cause);
        // Once a page shows, readiness belongs to the operation running on it.
        if (!shown) this.setBusy(false);
      }
      throw cause;
    }
  }

  /**
   * Records a clicked source sentence as the reading position. Ordered behind
   * admitted work and persisted through the ordered write chain with a v2
   * `TextAnchor`. The layout has already highlighted the sentence; nothing here
   * starts narration or writes a playback checkpoint. While narration owns the
   * checkpoint (`narrating`), the click neither moves nor persists the position.
   */
  requestSelect(anchor: TextAnchor): Promise<void> {
    const admittedClaim = this.claimRevision;
    const pending = this.order
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed || !this.ready || !this.state || this.narrating) return;
        this.dropClaim(admittedClaim);
        this.state = { ...this.state, anchor: { ...anchor, selected: true } };
        await this.persist(this.state);
        if (!this.disposed) this.view?.showPage(this.state);
      });
    this.order = pending;
    return pending;
  }

  /** Drops the step when the reader is busy or disposed, like a held page-turn key. */
  requestTurn(delta: number): Promise<void> {
    return this.request(() => this.turn(delta));
  }

  requestChapter(index: number): Promise<void> {
    return this.request(() => this.chapter(index));
  }

  /**
   * Reflows once for a burst of appearance changes. Settings are read when the
   * queued work runs, and only the newest revision may publish a page.
   */
  requestReflow(settings: () => ReaderSettings): Promise<void> {
    const revision = ++this.revision;
    const pending = this.order
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed || !this.state || revision !== this.revision) return;
        this.setBusy(true);
        try {
          const { theme, font } = settings();
          const state = await this.reflow(theme, font);
          if (!this.disposed && revision === this.revision) {
            // Repagination clears the speaking mark, so the claim is re-applied
            // after measurement instead of being remembered by the layout.
            const claimed = this.claim;
            if (claimed) {
              // Measurement cleared the mark, so this re-apply is mandatory even
              // when the claim task already ran; the claim task then skips.
              this.appliedClaim = this.claimRevision;
              this.view?.showPage(await this.follow(claimed));
            } else {
              this.view?.showPage(state);
            }
          }
        } catch (cause) {
          if (!this.disposed) this.view?.showError(cause);
        } finally {
          this.setBusy(false);
        }
      });
    this.order = pending;
    return pending;
  }

  /** Waits for admitted work, then closes; failure stays visible and retryable. */
  async requestClose(): Promise<void> {
    this.setBusy(true);
    try {
      await this.order;
      await this.close();
    } catch (cause) {
      if (!this.disposed) {
        this.view?.showError(cause);
        this.setBusy(false);
      }
      throw cause;
    }
  }

  /** Stops publishing immediately, then closes after admitted work settles. */
  dispose(): void {
    this.disposed = true;
    void this.order.finally(() => this.close()).catch(() => undefined);
  }

  private request(action: () => Promise<PageState>): Promise<void> {
    if (this.busy || this.disposed) return Promise.resolve();
    const admittedClaim = this.claimRevision;
    this.setBusy(true);
    this.view?.clearError();
    if (this.incomplete) this.view?.showError(this.incomplete);
    const pending = this.order
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        try {
          this.dropClaim(admittedClaim);
          const state = await action();
          if (!this.disposed) this.view?.showPage(state);
        } catch (cause) {
          if (!this.disposed) {
            const state = this.snapshot();
            if (state) this.view?.showPage(state);
            this.view?.showError(cause);
          }
        } finally {
          this.setBusy(false);
        }
      });
    this.order = pending;
    return pending;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    if (!this.disposed) this.view?.showBusy(busy);
  }

  close(): Promise<void> {
    this.closing ??= this.finishClose().catch((error) => {
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }

  private async finishClose(): Promise<void> {
    // Leaving right after a page turn still saves the new place.
    if (this.unsaved && !this.whole && !this.disposed) await this.completing;
    ++this.generation;
    if (this.ready && this.state) await this.persist(this.state);
    await this.writes.catch(() => undefined);
    await this.gateway.flush();
    this.ready = false;
    await this.layout?.destroy();
  }
}
