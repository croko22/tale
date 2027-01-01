import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { type Book_Serialize, type CoverImage, commands } from "../../bindings";
import { loadPdfCoverThumbnail } from "../../pdf/first-page-cover";
import { commandPdfSourceGateway } from "../../pdf/gateway";
import { BookCover } from "./BookCover";
import { COVER_THUMBNAIL_MIME, encodeCoverThumbnail } from "./cover-thumbnail";
import "./imported-book-cover.css";

type CoverJob = { run: () => Promise<void> };
type CoverBook = Pick<Book_Serialize, "id" | "contentHash" | "format" | "available">;
const waiting: CoverJob[] = [];
let active = 0;

// Only pending closures are shared, never cover bytes or object URLs. Removing
// disposed jobs also prevents long lists from retaining detached components.
function drain() {
  while (active < 3 && waiting.length) {
    const job = waiting.shift();
    if (!job) return;
    active += 1;
    void job.run().finally(() => {
      active -= 1;
      drain();
    });
  }
}

// Best effort: the original artwork is already visible, and a stale card never
// seeds the cache after its book identity changed.
async function cacheThumbnail(book: CoverBook, cover: CoverImage, stillCurrent: () => boolean) {
  try {
    const blob = new Blob([new Uint8Array(cover.bytes)], { type: cover.mimeType });
    const thumbnail = await encodeCoverThumbnail(blob);
    if (!thumbnail || !stillCurrent()) return;
    await commands.writeBookCoverCache(
      book.id,
      book.contentHash,
      thumbnail.mimeType,
      Array.from(thumbnail.bytes),
    );
  } catch {
    // A missing, read-only or outdated cache must never affect the card.
  }
}

// PDF covers are produced from physical page one and stored under the same
// shared WebP contract as EPUB artwork. A cached hit avoids both the stored-file
// read and the renderer; a miss renders into a bounded offscreen canvas.
async function cachePdfCover(
  book: CoverBook,
  show: (cover: CoverImage) => void,
  stillCurrent: () => boolean,
): Promise<boolean> {
  const thumbnail = await loadPdfCoverThumbnail(
    { id: book.id, contentHash: book.contentHash },
    {
      readCache: async (id, contentHash) => {
        const cached = await commands.readBookCoverCache(id, contentHash);
        if (
          cached.status !== "ok" ||
          !cached.data ||
          cached.data.mimeType !== COVER_THUMBNAIL_MIME
        ) {
          return null;
        }
        const bytes = Uint8Array.from(cached.data.bytes);
        if (bytes.byteLength === 0) return null;
        return { mimeType: COVER_THUMBNAIL_MIME, bytes };
      },
      writeCache: async (id, contentHash, cached) => {
        await commands.writeBookCoverCache(
          id,
          contentHash,
          cached.mimeType,
          Array.from(cached.bytes),
        );
      },
      readSource: (id) => commandPdfSourceGateway.readSource(id),
      stillCurrent,
    },
  );
  if (!thumbnail || !stillCurrent()) return false;
  show({ mimeType: thumbnail.mimeType, bytes: Array.from(thumbnail.bytes) });
  return true;
}

const CLOTHS = ["imported", "ink", "rose", "sage", "ochre"] as const;

/** A binding colour for a book without artwork: always the same one for that book. */
function clothOf(contentHash: string) {
  let sum = 0;
  for (const character of contentHash) sum += character.charCodeAt(0);
  return CLOTHS[sum % CLOTHS.length] ?? "imported";
}

/** Optional imported artwork; failures retain the existing generated fallback. */
export function ImportedBookCover(props: { book: Book_Serialize }) {
  const [url, setUrl] = createSignal<string>();
  const identity = createMemo(() =>
    JSON.stringify([props.book.id, props.book.contentHash, props.book.path, props.book.available]),
  );
  const release = () => {
    const previous = url();
    setUrl(undefined);
    if (previous) URL.revokeObjectURL(previous);
  };

  createEffect(
    on(identity, (currentIdentity) => {
      const book: CoverBook = {
        id: props.book.id,
        contentHash: props.book.contentHash,
        format: props.book.format,
        available: props.book.available,
      };
      let disposed = false;
      const stillCurrent = () => !disposed && identity() === currentIdentity;
      release();
      const show = (cover: CoverImage) => {
        if (!stillCurrent()) return;
        const blob = new Blob([new Uint8Array(cover.bytes)], { type: cover.mimeType });
        setUrl(URL.createObjectURL(blob));
      };
      const job: CoverJob = {
        run: async () => {
          if (disposed) return;
          if (book.format === "pdf") {
            let shown = false;
            try {
              shown = await cachePdfCover(book, show, stillCurrent);
            } catch {
              // The renderer and cache are optional; keep the visible fallback.
            }
            if (shown || !stillCurrent()) return;
            // Preserve the existing raw embedded JPEG path when page-one
            // production cannot succeed; the generated cover stays underneath.
            try {
              const result = await commands.readBookCover(book.id);
              if (!stillCurrent() || result.status !== "ok" || !result.data) return;
              show(result.data);
            } catch {
              // Optional artwork must never stop a card from opening the book.
            }
            return;
          }
          // EPUB covers use the shared bounded WebP cache before extraction.
          try {
            const cached = await commands.readBookCoverCache(book.id, book.contentHash);
            if (!stillCurrent()) return;
            if (cached.status === "ok" && cached.data?.mimeType === COVER_THUMBNAIL_MIME) {
              show(cached.data);
              return;
            }
          } catch {
            // Cache support is optional; fall through to extraction.
          }
          try {
            // The async boundary catches both rejected IPC and a synchronously
            // unavailable bridge, without special-casing browser shells or tests.
            const result = await commands.readBookCover(book.id);
            if (!stillCurrent() || result.status !== "ok" || !result.data) return;
            show(result.data);
            void cacheThumbnail(book, result.data, stillCurrent);
          } catch {
            // Optional artwork must never stop a card from opening the book.
          }
        },
      };
      onCleanup(() => {
        disposed = true;
        const index = waiting.indexOf(job);
        if (index !== -1) waiting.splice(index, 1);
        release();
      });
      if (props.book.available) {
        waiting.push(job);
        drain();
      }
    }),
  );

  return (
    <Show
      when={url()}
      keyed
      fallback={
        <BookCover
          edition={props.book.format.toUpperCase()}
          title={props.book.title}
          author={props.book.author ?? "Unknown author"}
          tone={clothOf(props.book.contentHash)}
        />
      }
    >
      {(source) => (
        <div class="book-cover imported-artwork" aria-hidden="true">
          <img
            src={source}
            alt=""
            onError={() => {
              if (url() === source) release();
            }}
          />
        </div>
      )}
    </Show>
  );
}
