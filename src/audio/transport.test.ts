import { describe, expect, it } from "vitest";
import {
  createTransport,
  type NarrationBook,
  type NarrationEvent,
  type NarrationStart,
  type TransportGateway,
  type TransportState,
} from "./transport";

const first: NarrationBook = { id: 1, title: "First", contentHash: "one" };
const second: NarrationBook = { id: 2, title: "Second", contentHash: "two" };
const chunks = ["One.", "Two.", "Three.", "Four."].map((text, index) => ({
  section: "s",
  start: index * 10,
  end: index * 10 + text.length,
  text,
}));

/** Lets every pending promise run, without the minimum delay of a timer. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The backend's rules: commands run one at a time in order, pause and resume
 * are intended as soon as they arrive, controls need a session, a chunk is
 * reported once when it is first heard, and a seek revives a failed session.
 * With `overtaking`, answers arrive before events that were reported earlier.
 * Events do not name the command that caused them, so then two late events can
 * leave a paused reader one step behind until the next play (seed 16719).
 */
function backend(overtaking: boolean) {
  let listen: (event: NarrationEvent) => void = () => undefined;
  let pausing = false;
  const session = { id: "", bookId: 0, index: -1, paused: false, live: false, heard: false };
  const work: (() => void)[] = [];
  /** Answers and events, delivered in the order the backend produced them. */
  const outbox: (() => void)[] = [];
  const log: string[] = [];

  const report = (kind: NarrationEvent["kind"]) => {
    const { id: sessionId, bookId, index } = session;
    outbox.push(() => listen({ kind, sessionId, bookId, index }));
  };
  const speak = () => {
    if (!session.live || session.paused || session.heard) return;
    session.heard = true;
    report("buffering");
    report("started");
  };
  const answer = (deliver: () => void) => {
    if (overtaking) deliver();
    else outbox.push(deliver);
  };
  /** Speaks the current chunk from its beginning. */
  const respeak = () => {
    session.heard = false;
    speak();
  };
  const command = (name: string, run: () => void) => {
    log.push(name);
    return new Promise<void>((resolve, reject) => {
      work.push(() => {
        try {
          run();
          answer(resolve);
        } catch (cause) {
          answer(() => reject(cause));
        }
      });
    });
  };
  const control = (name: string, run: () => void) =>
    command(name, () => {
      if (!session.id) throw new Error(`${name}: narration has not started`);
      run();
      speak();
    });
  const gateway: TransportGateway = {
    listen: async (handler) => {
      listen = handler;
      return () => undefined;
    },
    start: (request: NarrationStart) => {
      pausing = false;
      return command(`start ${request.bookId}:${request.index}`, () => {
        const { sessionId: id, bookId, index } = request;
        Object.assign(session, { id, bookId, index, paused: pausing, live: true });
        respeak();
      });
    },
    pause: () => {
      pausing = true;
      return control("pause", () => {
        session.paused = true;
      });
    },
    resume: () => {
      pausing = false;
      return control("resume", () => {
        session.paused = false;
      });
    },
    seek: (index) =>
      control(`seek ${index}`, () => {
        Object.assign(session, { index, live: true, heard: false });
      }),
    stop: () =>
      control("stop", () => {
        session.live = false;
      }),
    setVoice: () =>
      control("voice", () => {
        session.heard = false;
      }),
    setEnhancement: () => command("enhance", respeak),
  };
  return {
    gateway,
    session,
    log,
    /** Synthesis fails, so nothing more is heard. */
    crash: () => {
      if (!session.live) return;
      session.live = false;
      report("error");
    },
    /** Runs the oldest waiting command. */
    run: () => work.shift()?.(),
    /** Delivers the oldest waiting answer or event. */
    deliver: () => outbox.shift()?.(),
    emit: (event: Partial<NarrationEvent>) =>
      listen({
        kind: "started",
        sessionId: session.id,
        bookId: session.bookId,
        index: session.index,
        ...event,
      }),
    async drain() {
      await settle();
      while (work.length || outbox.length) {
        this.run();
        this.deliver();
        await settle();
      }
    },
  };
}

function setup(overtaking = false) {
  const it = backend(overtaking);
  const shown: number[] = [];
  let state: Readonly<TransportState> | undefined;
  let error: unknown;
  let voices = true;
  const transport = createTransport(it.gateway, {
    changed: (next) => {
      state = next;
    },
    show: (index) => shown.push(index),
    error: (cause) => {
      error = cause;
    },
    sound: () => {
      if (!voices) throw new Error("No voice.");
      return { provider: "p", voice: "v", rate: 1 };
    },
  });
  return {
    ...it,
    transport,
    shown,
    state: () => state as TransportState,
    error: () => error,
    removeVoices: () => {
      voices = false;
    },
  };
}

/** The first book playing its first chunk. */
async function playing() {
  const it = setup();
  void it.transport.start(first, chunks, 0);
  await it.drain();
  expect(it.state()).toMatchObject({ status: "playing", index: 0 });
  it.log.length = 0;
  return it;
}

describe("transport", () => {
  it("stops one book before it starts another", async () => {
    const it = await playing();
    it.transport.hold(second, chunks, 2);
    expect(it.state()).toMatchObject({ status: "paused", book: second, index: 2 });
    void it.transport.play();
    await settle();
    expect(it.log).toEqual(["stop"]);
    await it.drain();
    expect(it.log).toEqual(["stop", "start 2:2"]);
    expect(it.state().status).toBe("playing");
  });

  it("withdraws a start that is paused before it was sent", async () => {
    const it = await playing();
    it.transport.hold(first, chunks, 1);
    void it.transport.play();
    void it.transport.pause();
    await it.drain();
    expect(it.log).toEqual(["stop"]);
    expect(it.state()).toMatchObject({ status: "paused", index: 1 });
  });

  it("pauses a start that was already sent", async () => {
    const it = setup();
    void it.transport.start(first, chunks, 0);
    await settle();
    void it.transport.pause();
    await it.drain();
    expect(it.log).toEqual(["start 1:0", "pause"]);
    expect(it.session.paused).toBe(true);
    expect(it.state().status).toBe("paused");
  });

  it("keeps the failed chunk and continues there once a cause is removed", async () => {
    const it = await playing();
    it.emit({ kind: "error", index: 1, message: "Lost output." });
    expect(it.state()).toMatchObject({ status: "error", index: 1 });
    expect(it.error()).toEqual(new Error("Lost output."));
    void it.transport.setVoice("v", 2);
    void it.transport.recover();
    await it.drain();
    expect(it.log).toEqual(["start 1:1"]);
    expect(it.state().status).toBe("playing");
    expect(it.error()).toBeUndefined();
  });

  it("sends nothing without a voice or a chunk to speak", async () => {
    const it = setup();
    await it.transport.start(first, chunks, 9);
    expect(it.state().status).toBe("error");
    it.removeVoices();
    await it.transport.start(first, chunks, 0);
    expect(it.error()).toEqual(new Error("No voice."));
    expect(it.log).toEqual([]);
  });

  it("keeps an error that arrives before a resume is confirmed", async () => {
    const it = await playing();
    void it.transport.pause();
    await it.drain();
    void it.transport.play();
    it.emit({ kind: "error", message: "Lost output." });
    await it.drain();
    expect(it.state().status).toBe("error");
  });

  it("silences a seek that is still on its way after a failure", async () => {
    const it = await playing();
    void it.transport.step(1);
    await settle();
    it.emit({ kind: "error", message: "Lost output." });
    void it.transport.pause();
    await it.drain();
    expect(it.log).toEqual(["seek 1", "pause"]);
    expect(it.session.paused).toBe(true);
    expect(it.state().status).toBe("paused");
  });

  it("stays on the wanted chunk while events from before the last step arrive", async () => {
    const it = await playing();
    void it.transport.step(1);
    void it.transport.step(-1);
    it.emit({ index: 0 });
    it.emit({ index: 1 });
    expect(it.state().index).toBe(0);
    await it.drain();
    expect(it.state()).toMatchObject({ status: "playing", index: 0 });
    expect(it.session.index).toBe(0);
  });

  it("puts the status back when a change is refused", async () => {
    const it = await playing();
    it.gateway.setEnhancement = async () => {
      throw new Error("Refused.");
    };
    const change = it.transport.setEnhancement("off");
    expect(it.state().status).toBe("preparing");
    await expect(change).rejects.toThrow("Refused.");
    expect(it.state().status).toBe("playing");
  });

  it("agrees with the backend after any interleaving of actions and answers", async () => {
    /** Mulberry32: a failure names the seed that repeats it. */
    const random = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let seed = 0; seed < 10000; seed += 1) {
      const next = random(seed);
      const it = setup(seed % 4 > 1);
      const pick = (count: number) => Math.floor(next() * count);
      const book = () => (pick(2) ? first : second);
      const actions: [string, () => unknown][] = [
        ["start", () => it.transport.start(book(), chunks, pick(4))],
        ["hold", () => it.transport.hold(book(), chunks, pick(4))],
        ["play", () => it.transport.play()],
        ["pause", () => it.transport.pause()],
        ["forward", () => it.transport.step(1)],
        ["back", () => it.transport.step(-1)],
        ["voice", () => it.transport.setVoice("v", 1)],
        ["enhance", () => it.transport.setEnhancement("on")],
      ];
      void it.transport.start(first, chunks, 0);
      const done: string[] = [];
      const failing = seed % 2 === 1;
      for (let count = 0; count < 25; count += 1) {
        const choice = pick(4);
        if (failing && pick(12) === 0) {
          done.push("crash");
          it.crash();
        }
        if (choice === 0) it.run();
        else if (choice === 1) it.deliver();
        else if (choice === 2) await Promise.resolve();
        else {
          const [name, act] = actions[pick(actions.length)];
          done.push(name);
          void act();
        }
      }
      await it.drain();
      const { status, index, book: wanted } = it.state();
      const audible = it.session.live && !it.session.paused;
      const context = `seed ${seed}: ${done.join(", ")} -> ${it.log.join(", ")}`;
      if (!failing) expect(it.error(), context).toBeUndefined();
      expect(audible ? ["playing"] : failing ? ["paused", "error"] : ["paused"], context).toContain(
        status,
      );
      if (audible) {
        expect([it.session.bookId, it.session.index], context).toEqual([wanted?.id, index]);
      }
      // Whatever happened, play speaks the chunk on screen and pause silences it.
      const shown = Math.max(0, index);
      if (!audible) {
        void it.transport.play();
        await it.drain();
        expect(it.state().status, context).toBe("playing");
        expect([it.session.bookId, it.session.index], context).toEqual([wanted?.id, shown]);
      }
      expect(it.session.live && !it.session.paused, context).toBe(true);
      void it.transport.pause();
      await it.drain();
      expect(it.session.live && !it.session.paused, context).toBe(false);
    }
  });
});
