import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { AnnotationMenu, type PassageRequest } from "../annotations/AnnotationMenu";
import { createAnnotations } from "../annotations/createAnnotations";
import { chunkAt } from "../audio/chunks";
import type { NarrationController } from "../audio/narration";
import { visiblePage } from "../audio/visible-page";
import { type Book_Serialize, commands } from "../bindings";
import { Icon } from "../components/ui/Icon";
import { dismissPopovers } from "../components/ui/popover";
import { ViewControls } from "../components/ui/ViewControls";
import { errorMessage } from "../library";
import { type Appearance, forwardShortcut } from "../primitives/createAppearance";
import type { TextAnchor } from "./document";
import { EpubLayout, type PassageHit } from "./layout";
import { keyboardTurn } from "./page-turn";
import { EpubSession, type PageState } from "./session";
import "./reader.css";

async function unwrap<T>(
  result: Promise<{ status: "ok"; data: T } | { status: "error"; error: unknown }>,
): Promise<T> {
  const response = await result;
  if (response.status === "error") throw response.error;
  return response.data;
}

export function EpubReader(props: {
  book: Book_Serialize;
  appearance: Appearance;
  onClose(): void;
  registerClose(close: () => Promise<void>): void;
  narration?: NarrationController;
}) {
  let viewport: HTMLDivElement | undefined;
  const [page, setPage] = createSignal<PageState>();
  /** The page once its number is final; the rest of the book loads behind it. */
  const numbered = () => (page()?.partial ? undefined : page());
  const theme = () => props.appearance.theme();
  const font = () => props.appearance.readerFont();
  const [appliedFont, setAppliedFont] = createSignal(font());
  const [busy, setBusy] = createSignal(true);
  const [error, setError] = createSignal("");
  const annotations = createAnnotations(props.book.id);
  const [request, setRequest] = createSignal<PassageRequest>();
  let layout: EpubLayout | undefined;
  const [selection, setSelection] = createSignal<number>();
  let detachNarration: (() => void) | undefined;
  let observer: ResizeObserver | undefined;
  let disposed = false;
  const session = new EpubSession(
    {
      read: (id) => unwrap(commands.readEpubArchive(id)),
      save: (id, locator, version, sentence) =>
        unwrap(commands.setBookProgress(id, locator, version, sentence)),
      flush: async () => {
        await unwrap(commands.flushProgress());
      },
    },
    () => {
      if (!viewport) throw new Error("The reading viewport is not available.");
      layout = new EpubLayout(viewport, {
        onInteract: dismissPopovers,
        onKey: forwardShortcut,
        onPassage: openPassage,
      });
      layout.annotate(annotations.items());
      return layout;
    },
    {
      showPage: (state) => {
        setPage(state);
        watchViewport();
      },
      showBusy: (value) => setBusy(value),
      showError: (cause) =>
        setError(
          errorMessage(cause, "The EPUB could not be read. Your saved place has been preserved."),
        ),
      clearError: () => setError(""),
    },
  );

  createEffect(() => {
    // Read before the layout exists, or the effect would never run again.
    const items = annotations.items();
    const target = request()?.passage;
    layout?.annotate(items, target);
  });

  /** Opens the passage menu, with narration once the whole book can be played. */
  function openPassage(hit: PassageHit) {
    const chunks = session.chunks();
    const at = chunkAt(chunks, hit.passage.section, hit.passage.start);
    setRequest({
      ...hit,
      listen:
        props.narration && chunks.length ? () => void props.narration?.readFromHere(at) : undefined,
      deselect: () => layout?.deselect(),
      focus: () => layout?.activeFrame(),
    });
  }

  createEffect(() => {
    // Ownership follows actual playback for this book, never mere attachment:
    // a paused narrator must keep manual selection and page turns writable.
    session.setNarrating(props.narration?.owns(props.book) ?? false);
  });

  /** Paginates again when the viewport changes, from the first page on. */
  function watchViewport() {
    if (observer || disposed || !viewport) return;
    let width = viewport.clientWidth;
    let height = viewport.clientHeight;
    observer = new ResizeObserver(() => {
      if (viewport?.clientWidth === width && viewport?.clientHeight === height) return;
      width = viewport?.clientWidth ?? 0;
      height = viewport?.clientHeight ?? 0;
      void session.requestReflow(() => ({ theme: theme(), font: appliedFont() }));
    });
    observer.observe(viewport);
  }

  async function close() {
    await session.requestClose();
    if (!disposed) props.onClose();
  }
  createEffect(
    on(
      font,
      (value) => {
        const timer = window.setTimeout(() => setAppliedFont(value), 150);
        onCleanup(() => window.clearTimeout(timer));
      },
      { defer: true },
    ),
  );
  createEffect(
    on(
      [theme, appliedFont],
      () => {
        void session.requestReflow(() => ({ theme: theme(), font: appliedFont() }));
      },
      { defer: true },
    ),
  );
  onMount(() => {
    props.registerClose(close);
    void session
      .openReader(props.book, theme(), font())
      .then((state) => {
        if (disposed) return;
        try {
          detachNarration = props.narration?.attachReader(
            props.book,
            session.chunks(),
            chunkAt(session.chunks(), state.anchor.section, state.anchor.offset),
            (chunk) => {
              void session.followNarration(chunk);
            },
            () => {
              const text = session.snapshot()?.text;
              return text && visiblePage(session.chunks(), text);
            },
          );
        } catch (cause) {
          setError(
            errorMessage(cause, "The EPUB could not be read. Your saved place has been preserved."),
          );
          setBusy(false);
        }
      })
      .catch(() => undefined);
    const turn = (event: Event) => {
      void session.requestTurn((event as CustomEvent<number>).detail);
    };
    viewport?.addEventListener("epub-turn", turn);
    const selected = (event: Event) => {
      // A collapsed caret arrives as `detail: undefined`, which the DOM reports
      // as null. Only a real chunk index may offer the narration action.
      const detail = (event as CustomEvent<number | undefined | null>).detail;
      setSelection(typeof detail === "number" ? detail : undefined);
    };
    viewport?.addEventListener("epub-selection", selected);
    const sentence = (event: Event) => {
      const anchor = (event as CustomEvent<TextAnchor>).detail;
      void session.requestSelect(anchor);
      props.narration?.chooseStart(chunkAt(session.chunks(), anchor.section, anchor.offset));
    };
    viewport?.addEventListener("epub-sentence", sentence);
    onCleanup(() => {
      disposed = true;
      detachNarration?.();
      observer?.disconnect();
      viewport?.removeEventListener("epub-turn", turn);
      viewport?.removeEventListener("epub-selection", selected);
      viewport?.removeEventListener("epub-sentence", sentence);
      session.dispose();
    });
  });

  return (
    <section
      class="epub-reader"
      classList={{ "epub-reader-narratable": Boolean(props.narration) }}
      aria-label="EPUB reader"
      onKeyDown={(event) => {
        const delta = keyboardTurn(event);
        if (delta !== undefined) {
          event.preventDefault();
          void session.requestTurn(delta);
        }
      }}
    >
      <header class="topbar reader-topbar">
        <button
          type="button"
          class="text-button epub-back"
          aria-label="Back to library"
          onClick={() => void close().catch(() => undefined)}
        >
          <Icon name="back" size={18} /> Library
        </button>
        <div class="epub-reader-context">
          <span class="reader-book-title">{props.book.title}</span>
          <select
            class="epub-chapter"
            aria-label="Chapter"
            disabled={busy() || !page() || page()?.partial}
            value={page()?.chapter ?? 0}
            onChange={(event) => void session.requestChapter(Number(event.currentTarget.value))}
          >
            <For each={page()?.chapters ?? []}>
              {(title, index) => <option value={index()}>{title}</option>}
            </For>
          </select>
        </div>
        <ViewControls
          appearance={props.appearance}
          text={{ disabled: !page() }}
          themeDisabled={busy()}
        />
      </header>
      <Show when={error()}>
        <p class="epub-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={!request() && annotations.error()}>
        <p class="epub-error" role="alert">
          {annotations.error()}
        </p>
      </Show>
      <Show when={request()} keyed>
        {(open) => (
          <AnnotationMenu
            request={open}
            annotations={annotations}
            onClose={() => setRequest(undefined)}
          />
        )}
      </Show>
      <Show when={busy()}>
        <p class="epub-status" role="status">
          {page() ? "Updating pages…" : "Opening and paginating the EPUB…"}
        </p>
      </Show>
      <p id="epub-navigation-help" class="epub-navigation-help">
        Click a sentence to select it{props.narration ? "; Play starts there" : ""}. Click the left
        or right half of the page or its side margin to turn. Use Left/Right arrows or Page Up/Page
        Down on the keyboard. Select text by dragging. Right-click text to highlight it or add a
        note.
      </p>
      <div class="epub-page-area">
        <button
          type="button"
          class="epub-page-margin"
          aria-label="Turn page from left margin"
          tabIndex={-1}
          disabled={busy() || !page() || numbered()?.page === 1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void session.requestTurn(-1)}
        />
        <div class="epub-stage" ref={viewport} aria-describedby="epub-navigation-help" />
        <button
          type="button"
          class="epub-page-margin"
          aria-label="Turn page from right margin"
          tabIndex={-1}
          disabled={busy() || !page() || (numbered() && numbered()?.page === numbered()?.total)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void session.requestTurn(1)}
        />
      </div>
      <footer class="epub-footer">
        <nav class="epub-footer-nav" aria-label="Page navigation">
          <button
            type="button"
            class="text-button epub-page-control"
            aria-label="Previous page"
            disabled={busy() || !page() || numbered()?.page === 1}
            onClick={() => void session.requestTurn(-1)}
          >
            Previous page
          </button>
          <output aria-label="Page number" aria-live="polite">
            {numbered() ? `${numbered()?.page} / ${numbered()?.total}` : "— / —"}
          </output>
          <button
            type="button"
            class="text-button epub-page-control"
            aria-label="Next page"
            disabled={busy() || !page() || (numbered() && numbered()?.page === numbered()?.total)}
            onClick={() => void session.requestTurn(1)}
          >
            Next page
          </button>
        </nav>
        <Show when={selection() !== undefined && props.narration}>
          <button
            type="button"
            class="text-button epub-read-from-here"
            onClick={() => {
              const at = selection();
              if (at !== undefined) void props.narration?.readFromHere(at);
            }}
          >
            Read from here
          </button>
        </Show>
      </footer>
    </section>
  );
}
