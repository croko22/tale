import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import { NarrationBar } from "../src/audio/NarrationBar";
import {
  createNarration,
  type NarrationEvent,
  type NarrationGateway,
} from "../src/audio/narration";
import { VoiceSetup, type VoiceSetupGateway } from "../src/audio/VoiceSetup";
import type { Book_Serialize } from "../src/bindings";
import { Sidebar } from "../src/components/layout/Sidebar";
import { EpubReader } from "../src/epub/EpubReader";
import { createAppearance } from "../src/primitives/createAppearance";
import "../src/styles/index.css";
import "../src/epub/reader.css";

const bytes = Array.from(new Uint8Array(await (await fetch("/fixture.epub")).arrayBuffer()));
const book: Book_Serialize = {
  id: 1,
  contentHash: "reader-ui-fixture",
  format: "epub",
  path: "fixture.epub",
  title: "A quiet book",
  author: "Test author",
  coverPath: null,
  favorite: false,
  status: "reading",
  addedAt: 1,
  updatedAt: 1,
  available: true,
  progress: null,
};
Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke: async (command: string) => {
      if (command === "read_epub_archive") return bytes;
      if (command === "set_book_progress") return book;
      if (command === "flush_progress") return null;
      if (command === "annotations") return [];
      throw new Error(`Unexpected command ${command}`);
    },
  },
});

const offers = [
  { id: "english", name: "English", language: "en-US" },
  { id: "spanish", name: "Spanish", language: "es-MX" },
];
const bundle = {
  id: "bundle",
  name: "Many voices",
  language: "Multilingual",
  speakers: ["Ana", "Ben", "Chloe"].map((name) => ({
    id: `bundle:${name}`,
    name,
    language: "en-GB",
  })),
};
let favorites: string[] = [];
const voiceGateway: VoiceSetupGateway = {
  catalog: async () =>
    [...offers, bundle].map((voice) => ({
      ...voice,
      download_size: 67_000_000,
      installed: voice !== bundle,
      license: "Fixture license",
      license_url: "https://example.invalid/license",
    })),
  favorites: async () => favorites,
  setFavorite: async (id, favorite) => {
    favorites = favorites.filter((entry) => entry !== id);
    if (favorite) favorites.push(id);
    return [...favorites];
  },
  listen: async () => () => undefined,
  install: async () => undefined,
  cancel: async () => undefined,
};
let receive: (event: NarrationEvent) => void = () => undefined;
let request: Parameters<NarrationGateway["start"]>[0] | undefined;
const gateway: NarrationGateway = {
  listen: async (handler) => {
    receive = handler;
    return () => undefined;
  },
  providers: async () => [
    { id: "piper", name: "Piper", available: true, voices: offers, rateMin: 0.75, rateMax: 2.5 },
  ],
  start: async (next) => {
    request = next;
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

render(() => {
  const appearance = createAppearance({ theme: "light" });
  const [voicesOpen, setVoicesOpen] = createSignal(false);
  const narration = createNarration({ gateway });
  void narration.loadProviders();
  Object.assign(window, {
    readerUi: {
      async start() {
        await narration.play();
        if (request)
          receive({
            kind: "started",
            sessionId: request.sessionId,
            bookId: 1,
            index: request.index,
          });
      },
      state: () => ({
        status: narration.status(),
        index: narration.index(),
        voice: narration.voice(),
      }),
    },
  });
  return (
    <div class="app-shell">
      <Sidebar
        activeFilter="all"
        sampleOpen={false}
        readerOpen
        count={() => 2}
        onNavigate={() => undefined}
      />
      <main class="workspace" data-theme={appearance.theme()}>
        <EpubReader
          book={book}
          appearance={appearance}
          onClose={() => undefined}
          registerClose={() => undefined}
          narration={narration}
        />
        <NarrationBar narration={narration} onVoices={() => setVoicesOpen(true)} />
        <Show when={voicesOpen()}>
          <VoiceSetup
            active={narration.voice()}
            gateway={voiceGateway}
            onClose={() => setVoicesOpen(false)}
            onInstalled={() => undefined}
            onUse={(id) => narration.selectVoice(id)}
          />
        </Show>
      </main>
    </div>
  );
}, document.body);
