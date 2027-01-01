import { listen } from "@tauri-apps/api/event";
import { batch, createSignal, onCleanup } from "solid-js";
import { commands, type Enhancement } from "../bindings";
import { encodePosition } from "../epub/document";
import { errorMessage } from "../library";
import type { PlaybackChunk } from "./chunks";
import {
  createTransport,
  type NarrationBook,
  type NarrationEvent,
  type NarrationStatus,
  type TransportGateway,
} from "./transport";
import type { VisiblePage } from "./visible-page";

export type { NarrationBook, NarrationEvent, NarrationStatus } from "./transport";
export type VoiceSettings = {
  voice?: string | null;
  rate?: number | null;
  volume?: number | null;
  volumeLimit?: number | null;
  enhancement?: Enhancement | null;
};
export type NarrationProvider = {
  id: string;
  name: string;
  available: boolean;
  reason?: string | null;
  voices: { id: string; name: string; language: string }[];
  rateMin: number;
  rateMax: number;
};
/**
 * Single provider-choice rule: only available providers count; an available provider
 * that owns `voice` wins. A disabled provider is never chosen.
 */
export function providerOwningVoice(
  providers: readonly NarrationProvider[],
  voice: string,
): NarrationProvider | undefined {
  return providers.find(
    (provider) => provider.available && provider.voices.some((entry) => entry.id === voice),
  );
}

/**
 * Provider for speaking-rate limits and persistence: the available provider owning
 * `voice`, falling back to the first available provider when no voice is selected.
 * A disabled provider is never chosen.
 */
export function providerForVoice(
  providers: readonly NarrationProvider[],
  voice: string,
): NarrationProvider | undefined {
  const available = providers.filter((provider) => provider.available);
  return providerOwningVoice(available, voice) ?? available[0];
}
/** How far the volume can be allowed to go; the first one is the default. */
export const VOLUME_LIMITS = [1, 1.5, 2] as const;

/** Commands and events share this seam with deterministic playback tests. */
export type NarrationGateway = TransportGateway & {
  providers(): Promise<NarrationProvider[]>;
  settings(): Promise<VoiceSettings>;
  saveSettings(voice: string, rate: number): Promise<unknown>;
  setVolume(volume: number): Promise<unknown>;
  setVolumeLimit(limit: number): Promise<unknown>;
};

async function unwrap<T>(
  result: Promise<{ status: "ok"; data: T } | { status: "error"; error: unknown }>,
): Promise<T> {
  const value = await result;
  if (value.status === "error") throw value.error;
  return value.data;
}

/** The checkpoint saved when a chunk starts playing. */
export function chunkLocator(bookHash: string, chunk: PlaybackChunk): string {
  if (chunk.locator !== undefined) return chunk.locator;
  return encodePosition(bookHash, {
    section: chunk.section,
    offset: chunk.start,
    quote: chunk.quote ?? chunk.text.slice(0, 64),
    // Reopening the book highlights the sentence that was being read.
    selected: true,
  });
}

const desktopGateway: NarrationGateway = {
  listen: (handler) => listen<NarrationEvent>("narration", ({ payload }) => handler(payload)),
  providers: async () =>
    (await unwrap(commands.narrationProviders())).map((p) => ({
      id: p.id,
      name: p.name,
      available: p.available,
      reason: p.reason,
      voices: p.voices,
      rateMin: p.rate_min ?? 1,
      rateMax: p.rate_max ?? 1,
    })),
  start: (request) =>
    unwrap(
      commands.narrationStart({
        ...request,
        rate: request.rate,
        chunks: request.chunks.map((c) => ({
          section: c.section,
          start: c.start,
          end: c.end,
          text: c.text,
          locator: chunkLocator(request.bookHash, c),
        })),
      }),
    ),
  pause: () => unwrap(commands.narrationPause()),
  resume: () => unwrap(commands.narrationResume()),
  seek: (index) => unwrap(commands.narrationSeek(index)),
  stop: () => unwrap(commands.narrationStop()),
  setVoice: (voice, rate) => unwrap(commands.narrationSetVoice(voice, rate)),
  settings: () =>
    unwrap(commands.voiceSettings()).then((value) => ({
      voice: value.voice,
      rate: value.rate,
      volume: value.volume,
      volumeLimit: value.volume_limit,
      enhancement: value.enhancement,
    })),
  saveSettings: (voice, rate) => unwrap(commands.setVoiceSettings(voice, rate)),
  setVolume: (volume) => unwrap(commands.narrationSetVolume(volume)),
  setVolumeLimit: (limit) => unwrap(commands.narrationSetVolumeLimit(limit)),
  setEnhancement: (enhancement) => unwrap(commands.narrationSetEnhancement(enhancement)),
};

type Reader = {
  book: NarrationBook;
  chunks: PlaybackChunk[];
  index: number;
  follow(chunk: PlaybackChunk): void;
  /** The page on screen, or undefined while none can be described. */
  visible?(): VisiblePage | undefined;
};

/** Playback states in which narration actually owns the reading checkpoint. */
const OWNING_STATUSES: NarrationStatus[] = ["preparing", "buffering", "playing"];

/** One application-owned session; unmounting a reader only detaches its view. */
export function createNarration(options: { gateway?: NarrationGateway } = {}) {
  const gateway = options.gateway ?? desktopGateway;
  const [status, setStatus] = createSignal<NarrationStatus>("idle");
  const [index, setIndex] = createSignal(-1);
  const [book, setBook] = createSignal<NarrationBook>();
  const [chunks, setChunks] = createSignal<PlaybackChunk[]>([]);
  const [reader, setReader] = createSignal<Reader>();
  const [error, setError] = createSignal<string>();
  /** Play is waiting for a choice between the visible page and the current chunk. */
  const [pageOffer, setPageOffer] = createSignal(false);
  const [providers, setProviders] = createSignal<NarrationProvider[]>([]);
  const [voice, setVoice] = createSignal("");
  const [rate, setRate] = createSignal(1);
  const [volume, setVolumeSignal] = createSignal(1);
  let savedVolume = 1;
  const [volumeLimit, setVolumeLimitSignal] = createSignal<number>(VOLUME_LIMITS[0]);
  let savedVolumeLimit: number = VOLUME_LIMITS[0];
  let volumeLimitChange = 0;
  let volumeLimitQueue: Promise<unknown> = Promise.resolve();
  const [enhancement, setEnhancementSignal] = createSignal<Enhancement>("on");
  let savedEnhancement: Enhancement = "on";
  let enhancementChange = 0;
  /** Changes run one at a time, so the newest choice is also the last one applied. */
  let enhancementQueue: Promise<void> = Promise.resolve();
  let disposed = false;

  function report(cause: unknown) {
    setError(
      errorMessage(
        cause,
        "Narration could not continue. Check the voice or output device and retry.",
      ),
    );
  }

  /** Playback itself; this controller adds readers, voices, and settings. */
  const transport = createTransport(gateway, {
    changed: (state) =>
      batch(() => {
        setStatus(state.status);
        setBook(state.book);
        setChunks(state.chunks);
        setIndex(state.index);
        // Whatever makes playback go on also answers where it should.
        if (state.status === "preparing") setPageOffer(false);
      }),
    /** Shows a chunk in the attached reader when it holds the narrated book. */
    show: (at) => {
      const view = reader();
      const chunk = chunks()[at];
      if (chunk && view && view.book.id === book()?.id) view.follow(chunk);
    },
    error: (cause) => (cause === undefined ? setError(undefined) : report(cause)),
    sound: () => {
      const provider = providerOwningVoice(providers(), voice());
      if (!provider) throw new Error("Install a voice to start narration.");
      return { provider: provider.id, voice: voice(), rate: rate() };
    },
  });
  const { fail } = transport;

  async function loadProviders() {
    try {
      const [list, stored] = await Promise.all([
        gateway.providers(),
        gateway.settings().catch(() => ({}) as VoiceSettings),
      ]);
      if (disposed) return;
      setProviders(list);
      // Before the volume, which the slider cannot show over its limit.
      const limit = VOLUME_LIMITS.find((offered) => offered === stored.volumeLimit);
      savedVolumeLimit = limit ?? VOLUME_LIMITS[0];
      setVolumeLimitSignal(savedVolumeLimit);
      if (
        typeof stored.volume === "number" &&
        Number.isFinite(stored.volume) &&
        stored.volume >= 0 &&
        stored.volume <= savedVolumeLimit
      ) {
        savedVolume = stored.volume;
        setVolumeSignal(stored.volume);
      }
      if (stored.enhancement) {
        savedEnhancement = stored.enhancement;
        setEnhancementSignal(stored.enhancement);
      }
      const available = list.filter((provider) => provider.available);
      const installed = available.flatMap((provider) => provider.voices);
      const remembered = installed.find((candidate) => candidate.id === stored.voice);
      const preferred = remembered ?? installed[0];
      if (preferred && preferred.id !== voice()) setVoice(preferred.id);
      if (preferred && stored.rate !== null && stored.rate !== undefined) {
        const provider = providerOwningVoice(available, preferred.id);
        if (provider && stored.rate >= provider.rateMin && stored.rate <= provider.rateMax) {
          setRate(stored.rate);
        }
      }
    } catch (cause) {
      fail(cause);
    }
  }

  async function start(target: NarrationBook, all: PlaybackChunk[], at: number) {
    await transport.start(target, all, at);
  }

  /**
   * Whether narration currently owns this book's reading checkpoint. Ownership
   * requires actual playback for the same book, so an attached but paused or
   * idle controller leaves manual selection and page turns writable.
   */
  function owns(target: NarrationBook): boolean {
    const current = book();
    return (
      current?.id === target.id &&
      current.contentHash === target.contentHash &&
      OWNING_STATUSES.includes(status())
    );
  }

  function attachReader(
    target: NarrationBook,
    all: PlaybackChunk[],
    at: number,
    follow: Reader["follow"],
    visible?: Reader["visible"],
  ) {
    const view = { book: target, chunks: all, index: at, follow, visible };
    setReader(view);
    setPageOffer(false);
    const current = book();
    if (!current || current.id !== target.id || current.contentHash !== target.contentHash) {
      // A different book replaces the claim: narration must never start the book
      // that is no longer on screen.
      transport.hold(target, all, at);
    } else if (owns(target)) {
      // Same book, actively speaking: re-apply the held claim so a remounted
      // reader shows the sentence that is actually speaking. A paused or idle
      // remount keeps the anchor the reader restored from its checkpoint.
      const held = chunks()[index()];
      if (held) view.follow(held);
    }
    return () => {
      if (reader() === view) setReader(undefined);
    };
  }

  /** The visible page when it can be spoken and does not show the current chunk. */
  function otherPage(): number | undefined {
    const view = reader();
    if (!view || view.book.id !== book()?.id || owns(view.book)) return;
    const page = view.visible?.();
    return page && !page.shows(index()) ? page.first : undefined;
  }

  /** Plays, or asks first when the reader was moved to another page. */
  async function requestPlay() {
    if (otherPage() === undefined) await play();
    else setPageOffer(true);
  }

  async function playFromPage() {
    setPageOffer(false);
    const at = otherPage();
    if (at === undefined) await play();
    else await readFromHere(at);
  }

  function dismissPageOffer() {
    setPageOffer(false);
  }

  /** Stops playback and releases the output, keeping the place for the next Play. */
  function stop() {
    setPageOffer(false);
    const current = book();
    if (current) transport.hold(current, chunks(), Math.max(0, index()));
  }

  async function play() {
    setPageOffer(false);
    if (book() && chunks().length) {
      await transport.play();
    } else {
      const view = reader();
      if (view) await start(view.book, view.chunks, view.index);
    }
  }

  /** Makes the next Play start at `at`, for a sentence clicked while nothing is speaking. */
  function chooseStart(at: number) {
    const view = reader();
    if (!view?.chunks[at] || owns(view.book)) return;
    setPageOffer(false);
    transport.hold(view.book, view.chunks, at);
  }

  async function readFromHere(at: number) {
    const view = reader();
    if (view) await start(view.book, view.chunks, at);
  }

  async function step(delta: number) {
    setPageOffer(false);
    if (!book()) {
      const view = reader();
      if (view)
        await start(
          view.book,
          view.chunks,
          Math.max(0, Math.min(view.chunks.length - 1, view.index + delta)),
        );
      return;
    }
    await transport.step(delta);
  }

  async function setSpeakingRate(next: number) {
    const provider = providerForVoice(providers(), voice());
    if (!provider || !Number.isFinite(next) || next < provider.rateMin || next > provider.rateMax) {
      fail(new Error("This voice does not support that speaking rate."));
      return;
    }
    try {
      await transport.setVoice(voice(), next);
      setRate(next);
      if (provider.voices.some((entry) => entry.id === voice())) {
        await gateway.saveSettings(voice(), next);
      }
      await transport.recover();
    } catch (cause) {
      fail(cause);
    }
  }

  async function selectVoice(next: string) {
    const provider = providerOwningVoice(providers(), next);
    if (!provider) {
      fail(new Error("Install this voice before selecting it."));
      return;
    }
    try {
      await transport.setVoice(next, rate());
      setVoice(next);
      await gateway.saveSettings(next, rate());
      await transport.recover();
    } catch (cause) {
      fail(cause);
    }
  }

  async function setVolume(next: number) {
    if (!Number.isFinite(next) || next < 0 || next > volumeLimit()) {
      fail(new Error(`Choose a volume between 0 and ${volumeLimit() * 100} percent.`));
      return;
    }
    const previous = savedVolume;
    setVolumeSignal(next);
    try {
      await gateway.setVolume(next);
      savedVolume = next;
    } catch (cause) {
      setVolumeSignal(previous);
      report(cause);
    }
  }

  /**
   * Changes how far the volume goes, lowering a louder volume to it. Resolves to
   * whether it was saved.
   */
  function setVolumeLimit(next: number): Promise<boolean> {
    volumeLimitChange += 1;
    const change = volumeLimitChange;
    const show = (limit: number, loudness: number) =>
      batch(() => {
        setVolumeLimitSignal(limit);
        setVolumeSignal(loudness);
      });
    show(next, Math.min(volume(), next));
    const saved = volumeLimitQueue.then(async () => {
      try {
        await gateway.setVolumeLimit(next);
        savedVolumeLimit = next;
        savedVolume = Math.min(savedVolume, next);
        return true;
      } catch (cause) {
        report(cause);
        return false;
      } finally {
        if (change === volumeLimitChange) show(savedVolumeLimit, savedVolume);
      }
    });
    volumeLimitQueue = saved;
    return saved;
  }

  function setEnhancement(next: Enhancement): Promise<void> {
    enhancementChange += 1;
    const change = enhancementChange;
    setEnhancementSignal(next);
    enhancementQueue = enhancementQueue.then(async () => {
      try {
        await transport.setEnhancement(next);
        savedEnhancement = next;
      } catch (cause) {
        if (change === enhancementChange) setEnhancementSignal(savedEnhancement);
        report(cause);
      }
    });
    return enhancementQueue;
  }

  async function retry() {
    await loadProviders();
    if (book()) await transport.restart();
    else await play();
  }

  function dispose() {
    disposed = true;
    transport.dispose();
  }
  onCleanup(dispose);
  return {
    status,
    index,
    error,
    book,
    chunks,
    reader,
    owns,
    providers,
    voice,
    rate,
    volume,
    volumeLimit,
    enhancement,
    loadProviders,
    attachReader,
    chooseStart,
    readFromHere,
    play,
    requestPlay,
    pageOffer,
    playFromPage,
    dismissPageOffer,
    stop,
    pause: transport.pause,
    step,
    retry,
    selectVoice,
    setSpeakingRate,
    setVolume,
    setVolumeLimit,
    setEnhancement,
    dispose,
  };
}

export type NarrationController = ReturnType<typeof createNarration>;
