import { render } from "solid-js/web";
import { NarrationBar } from "../src/audio/NarrationBar";
import {
  createNarration,
  type NarrationController,
  type NarrationEvent,
  type NarrationGateway,
} from "../src/audio/narration";
import type {
  Book_Serialize,
  BookPage_Serialize,
  ReadingProgress_Serialize,
} from "../src/bindings";
import type { PdfSourceGateway } from "../src/pdf/gateway";
import { PdfReader } from "../src/pdf/PdfReader";
import { createAppearance } from "../src/primitives/createAppearance";
import { createReader, type ReaderGateway } from "../src/reader";
import { annotationStore } from "./annotation-store";
import "../src/styles/index.css";
import "../src/pdf/pdf.css";

/** Lowercase 64-character source hash the renderer accepts for its anchors. */
const FIXTURE_HASH = "0123456789abcdef".repeat(4);

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") ?? "canvas";
const bytes = Array.from(new Uint8Array(await (await fetch("/fixture.pdf")).arrayBuffer()));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const locator = params.get("locator");
const progress: ReadingProgress_Serialize | null =
  locator === null
    ? null
    : {
        locator,
        locatorVersion: Number(params.get("version") ?? "1"),
        sentenceIndex: Number(params.get("sentence") ?? "0"),
        updatedAt: 1,
      };

const book: Book_Serialize = {
  id: 1,
  contentHash: FIXTURE_HASH,
  format: "pdf",
  path: "fixture.pdf",
  title: "A rendered PDF",
  author: "Test author",
  coverPath: null,
  favorite: false,
  status: "reading",
  addedAt: 1,
  updatedAt: 1,
  available: true,
  progress,
};

function pageFor(id: number, index: number): BookPage_Serialize {
  if (index === 0) {
    return {
      bookId: id,
      format: "pdf",
      chapterIndex: 0,
      nextCursor: "page-2",
      chapter: {
        title: "Page 1",
        paragraphs: ["First page selectable text.", "Alpha bravo charlie delta."],
      },
    };
  }
  return {
    bookId: id,
    format: "pdf",
    chapterIndex: 1,
    nextCursor: null,
    chapter: {
      title: "Page 2",
      paragraphs: ["Second page selectable text", "Second page selectable text"],
    },
  };
}

type SavedCall = { id: number; locator: string; version: number; sentenceIndex: number };

const progressCalls: SavedCall[] = [];
const events: string[] = [];

const readerGateway: ReaderGateway = {
  readBook: async (id, cursor) => {
    if (mode === "unreadable") throw new Error("The document does not contain readable text.");
    return pageFor(id, cursor === null ? 0 : 1);
  },
  saveProgress: async (id, nextLocator, version, sentenceIndex) => {
    events.push("save");
    progressCalls.push({ id, locator: nextLocator, version, sentenceIndex });
    return {
      ...book,
      progress: { locator: nextLocator, locatorVersion: version, sentenceIndex, updatedAt: 2 },
    };
  },
  flushProgress: async () => {
    events.push("flush");
  },
};

const annotations = annotationStore();
Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: unknown) => annotations.run(command, args),
  },
});

const reader = createReader(readerGateway);
await reader.open(book);

const sourceGateway: PdfSourceGateway = {
  readSource: async () => {
    if (mode === "fallback" || mode === "unreadable") {
      throw { message: "PDF exceeds the 32 MiB source limit" };
    }
    if (mode === "slow") await delay(500);
    return bytes;
  },
};

let workspaceEl: HTMLElement | undefined;

/**
 * Narrows the workspace at a fixed window width, the way the responsive
 * sidebar does after crossing its breakpoint. It is the deterministic
 * container-width change the resize lifecycle must observe without a
 * `window.resize` event.
 */
function setWorkspaceWidth(width: number): boolean {
  if (!workspaceEl) return false;
  workspaceEl.style.flex = "0 0 auto";
  workspaceEl.style.width = `${width}px`;
  return true;
}

/** With `?narration=1`, a real player on a fake transport; events are sent by the test. */
let narration: NarrationController | undefined;
let sendEvent: ((event: NarrationEvent) => void) | undefined;
const narrationStarts: Parameters<NarrationGateway["start"]>[0][] = [];
const narrationGateway: NarrationGateway = {
  listen: async (handler) => {
    sendEvent = handler;
    return () => undefined;
  },
  providers: async () => [
    {
      id: "piper",
      name: "Piper",
      available: true,
      reason: null,
      voices: [{ id: "english", name: "English", language: "en-US" }],
      rateMin: 0.75,
      rateMax: 2.5,
    },
  ],
  start: async (request) => {
    narrationStarts.push(request);
  },
  pause: async () => undefined,
  resume: async () => undefined,
  seek: async () => undefined,
  stop: async () => undefined,
  setVoice: async () => undefined,
  setVolume: async () => undefined,
  setVolumeLimit: async () => undefined,
  setEnhancement: async () => undefined,
  settings: async () => ({ voice: "english", rate: 1 }),
  saveSettings: async () => undefined,
};

/** Reports that the player reached the chunk with this exact text. */
function speak(text: string): void {
  const last = narrationStarts[narrationStarts.length - 1];
  const index = last.chunks.findIndex((chunk) => chunk.text === text);
  sendEvent?.({ kind: "started", sessionId: last.sessionId, bookId: last.bookId, index });
}

const appearance = createAppearance({ theme: "light" });
const dispose = render(() => {
  if (params.has("narration")) {
    narration = createNarration({ gateway: narrationGateway });
    void narration.loadProviders();
    if (params.get("narration") === "previous") {
      const chunk = { section: "one", start: 0, end: 6, text: "First." };
      narration.attachReader(
        { id: 99, title: "The previous book", contentHash: "previous" },
        [chunk],
        0,
        () => undefined,
      );
    }
  }
  return (
    <div class="app-shell">
      <main class="workspace" data-theme={appearance.theme()} ref={workspaceEl}>
        <PdfReader
          reader={reader}
          book={book}
          appearance={appearance}
          onClose={() => undefined}
          sourceGateway={sourceGateway}
          narration={narration}
        />
        {narration && <NarrationBar narration={narration} onVoices={() => undefined} />}
      </main>
    </div>
  );
}, document.body);

async function close(): Promise<void> {
  dispose();
  await reader.close();
}

Object.assign(window, {
  pdfHarness: {
    mode,
    hash: FIXTURE_HASH,
    progressCalls,
    annotations,
    events,
    close,
    setWorkspaceWidth,
    narrationStarts,
    speak,
  },
});
