import type { Enhancement } from "../bindings";
import type { PlaybackChunk } from "./chunks";

export type NarrationBook = { id: number; title: string; contentHash: string };
export type NarrationStatus =
  | "idle"
  | "preparing"
  | "buffering"
  | "playing"
  | "paused"
  | "ended"
  | "error";
export type NarrationEvent = {
  kind: "started" | "ended" | "error" | "buffering";
  sessionId: string;
  bookId: number;
  index: number;
  message?: string | null;
};
/** Who speaks: an available provider, one of its voices, and a rate it accepts. */
export type Sound = { provider: string; voice: string; rate: number };
export type NarrationStart = Sound & {
  bookId: number;
  bookHash: string;
  sessionId: string;
  chunks: PlaybackChunk[];
  index: number;
};

/** The playback commands and events of the backend. */
export type TransportGateway = {
  listen(handler: (event: NarrationEvent) => void): Promise<() => void>;
  start(request: NarrationStart): Promise<unknown>;
  pause(): Promise<unknown>;
  resume(): Promise<unknown>;
  seek(index: number): Promise<unknown>;
  stop(): Promise<unknown>;
  setVoice(voice: string, rate: number): Promise<unknown>;
  setEnhancement(enhancement: Enhancement): Promise<unknown>;
};

export type TransportState = {
  status: NarrationStatus;
  book: NarrationBook | undefined;
  chunks: PlaybackChunk[];
  /** The wanted chunk, which the audio may still be catching up with. */
  index: number;
};

export type TransportListener = {
  /** Playback changed; called before the matching `show`. */
  changed(state: Readonly<TransportState>): void;
  /** The reader should show this chunk. */
  show(index: number): void;
  /** Playback stopped working, or works again without a cause. */
  error(cause: unknown): void;
  /**
   * The sound of a new session, read when its start is sent. Throws when no
   * voice can speak.
   */
  sound(): Sound;
};

/**
 * What the backend holds for the wanted book:
 * - `held`: nothing; the next play starts at the wanted chunk
 * - `starting`: nothing yet; a start waits for its turn
 * - `live`: a session that takes controls
 * - `failed`: a session that stopped on an error and takes none
 */
type Phase = "held" | "starting" | "live" | "failed";

/**
 * Plays one book at a time through the backend.
 *
 * Every action takes effect here at once and may be called while another is
 * still running: this module orders the commands, ignores answers and events
 * that a newer action made obsolete, and undoes what the backend refused.
 */
export function createTransport(gateway: TransportGateway, listener: TransportListener) {
  let state: TransportState = { status: "idle", book: undefined, chunks: [], index: -1 };
  let phase: Phase = "held";
  /** Identity of the wanted session; empty while none is. */
  let session = "";
  let paused = false;
  let disposed = false;
  let unlisten: (() => void) | undefined;
  /**
   * The backend may have a session that is not stopped, even one no longer
   * wanted. A failed one counts: a seek already on its way revives it.
   */
  let occupied = false;
  /** A stop still running; the next start waits so it cannot be stopped too. */
  let stopping: Promise<unknown> | undefined;
  /** The newest start; a seek sent before it finishes would find no session. */
  let starting: Promise<void> | undefined;
  /** Chunk a step moved to but not heard yet; other events are from before the step. */
  let awaited: number | undefined;
  /**
   * The awaited chunk was reported since the newest seek was sent. It stays
   * awaited until that seek is answered: the report may be from before it.
   */
  let arrived = false;
  /** Session with a running seek, which also sends the newer targets of rapid steps. */
  let seeking: string | undefined;
  /** Newest target of the running seek. */
  let target = -1;
  /** Counts targets: stepping away and back needs a new seek, its start was ignored. */
  let targets = 0;

  function update(change: Partial<TransportState>) {
    state = { ...state, ...change };
    listener.changed(state);
  }

  function fail(cause: unknown) {
    update({ status: "error" });
    listener.error(cause);
  }

  /** The one place that replaces the wanted session. */
  function replace(next: { phase: Phase; session: string; paused: boolean }) {
    ({ phase, session, paused } = next);
    awaited = undefined;
    arrived = false;
  }

  const wanted = (id: string) => id === session && !disposed;

  const ready = gateway
    .listen((event) => {
      if (!session || !wanted(event.sessionId) || event.bookId !== state.book?.id) return;
      receive(event);
    })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
  // Keep a failed listener visible on the next action, never an unhandled rejection.
  void ready.catch(fail);

  function receive(event: NarrationEvent) {
    if (event.kind === "error") {
      // The queue names the last heard chunk; a retry must speak the wanted one.
      const at = awaited ?? event.index;
      // A running seek may still speak, and then only its target counts.
      if (seeking !== session) awaited = undefined;
      phase = "failed";
      if (state.chunks[at]) update({ index: at });
      fail(new Error(event.message ?? "Narration stopped unexpectedly. Retry this chunk."));
    } else if (event.kind === "ended") {
      if (awaited === undefined || arrived) update({ status: "ended" });
    } else if (event.kind === "buffering") {
      if (!paused) update({ status: "buffering" });
    } else {
      // Also after a failure: a seek already on its way speaks again.
      phase = "live";
      if (!state.chunks[event.index] || (awaited !== undefined && awaited !== event.index)) return;
      if (seeking === session) arrived = true;
      else awaited = undefined;
      update(paused ? { index: event.index } : { index: event.index, status: "playing" });
      listener.error(undefined);
      // A paused session can still deliver one last started event. It must not
      // pull a reader away from a position the user moved manually.
      if (!paused) listener.show(event.index);
    }
  }

  /** Speaks `chunks` of `book` from `at`, replacing whatever plays. */
  async function start(book: NarrationBook, chunks: PlaybackChunk[], at: number) {
    try {
      listener.sound();
      if (!chunks[at]) throw new Error("There is no readable text at this position.");
    } catch (cause) {
      fail(cause);
      return;
    }
    const id = crypto.randomUUID();
    replace({ phase: "starting", session: id, paused: false });
    update({ status: "preparing", book, chunks, index: at });
    listener.error(undefined);
    starting = launch(id, book, chunks, at);
    await starting;
  }

  async function launch(id: string, book: NarrationBook, chunks: PlaybackChunk[], at: number) {
    try {
      await ready;
      if (stopping) await stopping;
      if (!wanted(id)) return;
      const sound = listener.sound();
      phase = "live";
      occupied = true;
      await gateway.start({
        ...sound,
        bookId: book.id,
        bookHash: book.contentHash,
        sessionId: id,
        chunks,
        index: at,
      });
    } catch (cause) {
      if (!wanted(id)) return;
      phase = "failed";
      fail(cause);
    }
  }

  /** Stops any playback and waits, paused, at `at` for the next play. */
  function hold(book: NarrationBook, chunks: PlaybackChunk[], at: number) {
    if (occupied) {
      occupied = false;
      const stop = gateway.stop().catch(() => undefined);
      stopping = stop;
      void stop.then(() => {
        if (stopping === stop) stopping = undefined;
      });
    }
    replace({ phase: "held", session: "", paused: true });
    update({ status: "paused", book, chunks, index: at });
    listener.error(undefined);
  }

  async function pause() {
    if (phase === "starting" && state.book) {
      // Not sent yet, so there is nothing to pause: withdraw it instead.
      hold(state.book, state.chunks, state.index);
      return;
    }
    const id = session;
    paused = true;
    try {
      // A seek already on its way would speak again after a failure.
      if (phase === "live" || (phase === "failed" && seeking === id)) await gateway.pause();
      if (id === session && paused) update({ status: "paused" });
    } catch (cause) {
      if (id === session) fail(cause);
    }
  }

  /** Continues a paused session, or starts at the wanted chunk of the held book. */
  async function play() {
    if (state.status !== "paused" || phase !== "live") {
      if (state.book) await start(state.book, state.chunks, state.status === "ended" ? 0 : here());
      return;
    }
    const id = session;
    paused = false;
    try {
      await gateway.resume();
      if (id === session && phase === "live" && !paused) {
        update({ status: state.index < 0 ? "preparing" : "playing" });
      }
    } catch (cause) {
      if (id !== session) return;
      paused = true;
      fail(cause);
    }
  }

  const here = () => Math.max(0, state.index);

  /** Speaks the wanted chunk of the current book again on a new session. */
  async function restart() {
    if (state.book) await start(state.book, state.chunks, here());
  }

  /** Continues at `at` after a failure, or waits there while paused. */
  async function recover(at: number) {
    if (!state.book) return;
    if (paused) hold(state.book, state.chunks, at);
    else await start(state.book, state.chunks, at);
  }

  /** Moves `delta` chunks at once; the audio catches up. */
  async function step(delta: number) {
    const from = state.index;
    const at = Math.max(0, Math.min(state.chunks.length - 1, from + delta));
    if (at === from) return;
    if (phase === "failed") {
      await recover(at);
      if (paused) listener.show(at);
      return;
    }
    if (phase === "held") paused = true;
    else awaited = at;
    update(paused ? { index: at } : { index: at, status: "preparing" });
    listener.show(at);
    if (phase !== "held") await seek(at, from);
  }

  /**
   * Sends one seek at a time and only the newest target, so rapid steps never
   * queue up. A failure returns to `from` or to the last seek that succeeded.
   */
  async function seek(at: number, from: number) {
    const id = session;
    target = at;
    targets += 1;
    if (seeking === id) return;
    seeking = id;
    let confirmed = from;
    let sent: number | undefined;
    const current = () => wanted(id) && phase === "live";
    try {
      await starting;
      while (current() && sent !== targets) {
        sent = targets;
        arrived = false;
        const next = target;
        await gateway.seek(next);
        confirmed = next;
      }
      if (current() && arrived) awaited = undefined;
    } catch (cause) {
      if (current()) {
        awaited = undefined;
        update({ index: confirmed });
        listener.show(confirmed);
        fail(cause);
      }
    } finally {
      if (seeking === id) {
        seeking = undefined;
        if (phase === "failed") awaited = undefined;
      }
    }
  }

  /**
   * Sends a change that speaks the current chunk again. The status is set first,
   * because a cached chunk can start before the change is confirmed, and is put
   * back when the change is refused, because the audio then plays on.
   */
  async function resynthesize(send: () => Promise<unknown>) {
    const id = session;
    const before = state.status;
    if (phase === "live" && !paused && before !== "ended") update({ status: "preparing" });
    try {
      await send();
    } catch (cause) {
      if (id === session && state.status === "preparing") update({ status: before });
      throw cause;
    }
  }

  /** Gives a live session another voice or rate; a later start reads its own. */
  async function setVoice(voice: string, rate: number) {
    if (phase === "live") await resynthesize(() => gateway.setVoice(voice, rate));
  }

  /** Changes the enhancement of this and later sessions. */
  function setEnhancement(enhancement: Enhancement) {
    return resynthesize(() => gateway.setEnhancement(enhancement));
  }

  return {
    start,
    hold,
    play,
    pause,
    step,
    restart,
    /** Continues after a failure, for a change that may have removed its cause. */
    recover: async () => {
      if (phase === "failed") await recover(here());
    },
    setVoice,
    setEnhancement,
    fail,
    dispose() {
      disposed = true;
      unlisten?.();
    },
  };
}
