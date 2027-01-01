import { createRoot } from "solid-js";
import { render } from "solid-js/web";
import {
  createNarration,
  type NarrationController,
  type NarrationGateway,
} from "../src/audio/narration";
import type { Book_Serialize } from "../src/bindings";
import { EpubReader } from "../src/epub/EpubReader";
import { EpubLayout } from "../src/epub/layout";
import type { EpubGateway, PageState } from "../src/epub/session";
import { EpubSession } from "../src/epub/session";
import { createAppearance } from "../src/primitives/createAppearance";
import { annotationStore } from "./annotation-store";
import "../src/styles/index.css";
import "../src/epub/reader.css";

const appearance = createAppearance({ theme: "light" });
const bytes = Array.from(new Uint8Array(await (await fetch("/fixture.epub")).arrayBuffer()));
const book: Book_Serialize = {
  id: 1,
  contentHash: "fixture-hash",
  format: "epub",
  path: "fixture.epub",
  title: "Structured fixture",
  author: "Test author",
  coverPath: null,
  favorite: false,
  status: "reading",
  addedAt: 1,
  updatedAt: 1,
  available: true,
  progress: null,
};
const saves: Parameters<EpubGateway["save"]>[] = [];
let session: EpubSession;
let state: PageState;
let narration: NarrationController | undefined;
const annotations = annotationStore();
const narrationStarts: Parameters<NarrationGateway["start"]>[0][] = [];
const stage = document.createElement("div");
stage.style.cssText = "position:relative;width:600px;height:500px;overflow:hidden";
document.body.append(stage);
function gateway(): EpubGateway {
  return {
    read: async () => bytes,
    save: async (...args) => {
      saves.push(args);
    },
    flush: async () => undefined,
  };
}
/** Injected transport: no device, no network, every command observable. */
function narrationGateway(): NarrationGateway {
  return {
    listen: async () => () => undefined,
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
    settings: async () => ({ voice: "english", rate: 1 }),
    saveSettings: async () => undefined,
    setVolume: async () => undefined,
    setVolumeLimit: async () => undefined,
    setEnhancement: async () => undefined,
  };
}
function installTauri() {
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (command === "read_epub_archive") return bytes;
        if (command === "set_book_progress") {
          saves.push([
            Number(args.id),
            String(args.locator),
            Number(args.locatorVersion),
            Number(args.sentenceIndex),
          ]);
          return book;
        }
        if (command === "flush_progress") return null;
        if (command in annotations.commands) return annotations.run(command, args);
        throw new Error(`Unexpected command ${command}`);
      },
    },
  });
}
const harness = {
  saves,
  annotations,
  async open(progress = book.progress) {
    session = new EpubSession(gateway(), () => new EpubLayout(stage));
    state = await session.open({ ...book, progress }, "light", 18);
    return state;
  },
  async turn(delta: number) {
    state = await session.turn(delta);
    return state;
  },
  async chapter(index: number) {
    state = await session.chapter(index);
    return state;
  },
  async reflow(font: number) {
    stage.style.width = "470px";
    stage.style.height = "360px";
    state = await session.reflow("dark", font);
    return state;
  },
  close() {
    return session.close();
  },
  current: () => state,
  async showView() {
    stage.remove();
    installTauri();
    render(
      () => (
        <EpubReader
          book={book}
          appearance={appearance}
          onClose={() => undefined}
          registerClose={() => undefined}
        />
      ),
      document.body,
    );
  },
  /** Renders the real reader with a real narration controller on a fake gateway. */
  async showViewWithNarration(progress: Book_Serialize["progress"] = book.progress) {
    stage.remove();
    installTauri();
    const controller = createRoot(() => createNarration({ gateway: narrationGateway() }));
    narration = controller;
    render(
      () => (
        <EpubReader
          book={{ ...book, progress }}
          appearance={appearance}
          onClose={() => undefined}
          registerClose={() => undefined}
          narration={controller}
        />
      ),
      document.body,
    );
  },
  loadVoices: () => narration?.loadProviders(),
  narrationStatus: () => narration?.status(),
  narrationBookId: () => narration?.book()?.id,
  narrationStarts: () => narrationStarts.length,
  /** Presses Play after browsing; returns the offered start and the chunk before it. */
  async playFromPage() {
    await narration?.loadProviders();
    await narration?.requestPlay();
    const offered = narration?.pageOffer();
    await narration?.playFromPage();
    const last = narrationStarts.at(-1);
    return last && { offered, start: last.chunks[last.index], before: last.chunks[last.index - 1] };
  },
  /** Presses Play and returns the text of the sentence playback starts at. */
  async playNarration() {
    await narration?.loadProviders();
    await narration?.play();
    const last = narrationStarts.at(-1);
    return last?.chunks[last.index].text;
  },
};
Object.assign(window, { epubHarness: harness });
export type Harness = typeof harness;
