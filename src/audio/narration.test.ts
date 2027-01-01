import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  chunkLocator,
  createNarration,
  type NarrationEvent,
  type NarrationGateway,
  type NarrationProvider,
  type VoiceSettings,
} from "./narration";

const book = { id: 7, title: "First book", contentHash: "first-hash" };
const otherBook = { id: 8, title: "Other book", contentHash: "other-hash" };
const chunks = [
  { section: "one", start: 0, end: 6, text: "First.", quote: "First. Second." },
  { section: "two", start: 0, end: 7, text: "Second.", quote: "Second." },
];

function setup() {
  let receive: (event: NarrationEvent) => void = () => undefined;
  const gateway: NarrationGateway = {
    listen: vi.fn(async (handler) => {
      receive = handler;
      return () => undefined;
    }),
    providers: vi.fn(async () => [
      {
        id: "piper",
        name: "Piper",
        available: true,
        reason: null,
        voices: [{ id: "english", name: "English", language: "en-US" }],
        rateMin: 0.75,
        rateMax: 2.5,
      },
    ]),
    start: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    seek: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setVoice: vi.fn(async () => undefined),
    settings: vi.fn(async () => ({ voice: null, rate: null, volume: null })),
    saveSettings: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setVolumeLimit: vi.fn(async () => undefined),
    setEnhancement: vi.fn(async () => undefined),
  };
  return createRoot((dispose) => {
    const controller = createNarration({ gateway });
    return { controller, gateway, dispose, receive: (event: NarrationEvent) => receive(event) };
  });
}

describe("application-owned narration", () => {
  it("falls back to Piper when the remembered Kokoro bundle is damaged", async () => {
    const { controller: n, gateway, dispose } = setup();
    const [piper] = await gateway.providers();
    vi.mocked(gateway.providers).mockResolvedValue([
      piper,
      { ...piper, id: "kokoro", name: "Kokoro", available: false, reason: "Damaged.", voices: [] },
    ]);
    vi.mocked(gateway.settings).mockResolvedValue({ voice: "kokoro:one", rate: 1.5 });
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    expect(vi.mocked(gateway.start).mock.calls[0][0]).toMatchObject({
      provider: "piper",
      voice: "english",
      rate: 1.5,
    });
    expect(n.error()).toBeUndefined();
    dispose();
  });

  it("keeps narration and controls after the reader detaches, and ignores stale book events", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    const follow = vi.fn();
    const detach = n.attachReader(book, chunks, 0, follow);
    await n.loadProviders();
    await n.play();
    const firstSession = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId: firstSession, bookId: 7, index: 0 });
    expect(follow).toHaveBeenCalledWith(chunks[0]);
    detach();
    receive({ kind: "started", sessionId: firstSession, bookId: 7, index: 1 });
    expect(n.status()).toBe("playing");
    expect(n.book()?.id).toBe(7);
    expect(n.index()).toBe(1);
    expect(gateway.stop).not.toHaveBeenCalled();
    const followOther = vi.fn();
    n.attachReader(otherBook, chunks, 0, followOther);
    receive({ kind: "started", sessionId: firstSession, bookId: 7, index: 0 });
    expect(followOther).not.toHaveBeenCalled();
    await n.readFromHere(1);
    expect(n.book()?.id).toBe(8);
    receive({ kind: "started", sessionId: firstSession, bookId: 7, index: 1 });
    expect(n.status()).toBe("preparing");
    dispose();
  });

  it("re-applies the held chunk when the same book remounts a reader", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 1 });
    const remounted = vi.fn();
    n.attachReader(book, chunks, 0, remounted);
    expect(remounted).toHaveBeenCalledOnce();
    expect(remounted).toHaveBeenCalledWith(chunks[1]);
    expect(n.book()?.id).toBe(7);
    dispose();
  });

  it("reports checkpoint ownership only while the same book is actually speaking", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    // Attaching the book in paused status is not playback ownership.
    expect(n.status()).toBe("paused");
    expect(n.owns(book)).toBe(false);
    await n.loadProviders();
    await n.play();
    expect(n.owns(book)).toBe(true);
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    expect(n.status()).toBe("playing");
    expect(n.owns(book)).toBe(true);
    expect(n.owns(otherBook)).toBe(false);
    await n.pause();
    expect(n.owns(book)).toBe(false);
    dispose();
  });

  it("keeps the restored position when the same book remounts while paused", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 1 });
    await n.pause();
    const remounted = vi.fn();
    n.attachReader(book, chunks, 0, remounted);
    // A paused attachment is not a claim: the reader restores its own anchor.
    expect(remounted).not.toHaveBeenCalled();
    dispose();
  });

  it("ignores a late playback event while paused so it cannot displace manual reading", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    const follow = vi.fn();
    n.attachReader(book, chunks, 0, follow);
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 1 });
    expect(follow).toHaveBeenCalledWith(chunks[1]);
    await n.pause();
    follow.mockClear();
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    expect(follow).not.toHaveBeenCalled();
    expect(n.status()).toBe("paused");
    dispose();
  });

  it("attaches a different book and narrates the one the reader shows", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 1 });
    n.attachReader(otherBook, chunks, 0, vi.fn());
    expect(n.book()?.id).toBe(8);
    expect(n.status()).toBe("paused");
    expect(gateway.stop).toHaveBeenCalledOnce();
    await n.play();
    const calls = vi.mocked(gateway.start).mock.calls;
    const started = calls[calls.length - 1]?.[0];
    expect(started?.bookId).toBe(8);
    expect(n.book()?.id).toBe(8);
    dispose();
  });

  it("steps while paused without autoplay and resumes the same session", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    await n.pause();
    await n.step(1);
    expect(n.status()).toBe("paused");
    expect(n.index()).toBe(1);
    expect(gateway.seek).toHaveBeenCalledWith(1);
    expect(gateway.resume).not.toHaveBeenCalled();
    await n.play();
    expect(gateway.resume).toHaveBeenCalledOnce();
    expect(gateway.start).toHaveBeenCalledOnce();
    dispose();
  });

  describe("playing after browsing to another page", () => {
    const three = ["One.", "Two.", "Three."].map((text, index) => ({
      section: String(index),
      start: 0,
      end: text.length,
      text,
    }));

    /** Paused on the first chunk while the reader shows the page of `shown`. */
    async function paused(shown: { at: number | undefined }) {
      const s = setup();
      s.controller.attachReader(book, three, 0, vi.fn(), () => ({
        first: shown.at,
        shows: (index) => index === shown.at,
      }));
      await s.controller.loadProviders();
      return { ...s, n: s.controller };
    }

    it("asks before leaving the visible page and starts at its first chunk", async () => {
      const { n, gateway, dispose } = await paused({ at: 2 });
      await n.requestPlay();
      expect(n.pageOffer()).toBe(true);
      expect(gateway.start).not.toHaveBeenCalled();
      await n.playFromPage();
      expect(n.pageOffer()).toBe(false);
      expect(vi.mocked(gateway.start).mock.calls[0][0].index).toBe(2);
      dispose();
    });

    it("continues from the current passage when chosen", async () => {
      const { n, gateway, dispose } = await paused({ at: 2 });
      await n.requestPlay();
      await n.play();
      expect(n.pageOffer()).toBe(false);
      expect(vi.mocked(gateway.start).mock.calls[0][0].index).toBe(0);
      dispose();
    });

    it("plays at once when the passage is visible or the page offers no text", async () => {
      for (const at of [0, undefined]) {
        const { n, gateway, dispose } = await paused({ at });
        await n.requestPlay();
        expect(n.pageOffer()).toBe(false);
        expect(gateway.start).toHaveBeenCalledOnce();
        dispose();
      }
    });

    it("uses the page shown when the choice is made", async () => {
      const shown = { at: 1 };
      const { n, gateway, dispose } = await paused(shown);
      await n.requestPlay();
      shown.at = 2;
      await n.playFromPage();
      expect(vi.mocked(gateway.start).mock.calls[0][0].index).toBe(2);
      dispose();
    });

    it("withdraws the question when playback is retried", async () => {
      const { n, dispose } = await paused({ at: 2 });
      await n.requestPlay();
      expect(n.pageOffer()).toBe(true);
      await n.retry();
      expect(n.pageOffer()).toBe(false);
      dispose();
    });

    it("withdraws the question when it is dismissed or the reader moves on", async () => {
      const { n, gateway, dispose } = await paused({ at: 2 });
      await n.requestPlay();
      n.dismissPageOffer();
      expect(n.pageOffer()).toBe(false);
      await n.requestPlay();
      n.chooseStart(1);
      expect(n.pageOffer()).toBe(false);
      await n.requestPlay();
      await n.step(1);
      expect(n.pageOffer()).toBe(false);
      expect(gateway.start).not.toHaveBeenCalled();
      dispose();
    });
  });

  describe("instant chunk changes", () => {
    const five = ["One.", "Two.", "Three.", "Four.", "Five."].map((text, index) => ({
      section: "one",
      start: index * 10,
      end: index * 10 + text.length,
      text,
    }));

    /** Playing the first of five chunks, with seeks that wait to be settled. */
    async function playing() {
      const s = setup();
      const follow = vi.fn();
      s.controller.attachReader(book, five, 0, follow);
      await s.controller.loadProviders();
      await s.controller.play();
      const { sessionId } = vi.mocked(s.gateway.start).mock.calls[0][0];
      const started = (index: number) =>
        s.receive({ kind: "started", sessionId, bookId: 7, index });
      started(0);
      follow.mockClear();
      const seeks: { index: number; ok(): void; fail(): void }[] = [];
      vi.mocked(s.gateway.seek).mockImplementation(
        (index) =>
          new Promise((resolve, reject) => {
            seeks.push({
              index,
              ok: () => resolve(undefined),
              fail: () => reject(new Error("Seek failed.")),
            });
          }),
      );
      return { ...s, n: s.controller, follow, sessionId, started, seeks };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve));

    it("moves the passage and the page before the seek or the audio is ready", async () => {
      const { n, follow, seeks, dispose } = await playing();
      void n.step(1);
      expect(n.index()).toBe(1);
      expect(n.status()).toBe("preparing");
      expect(follow).toHaveBeenLastCalledWith(five[1]);
      await settle();
      expect(seeks.map((seek) => seek.index)).toEqual([1]);
      dispose();
    });

    it("counts every rapid click and sends only the newest target", async () => {
      const { n, seeks, dispose } = await playing();
      void n.step(1);
      await settle();
      void n.step(1);
      void n.step(1);
      void n.step(1);
      expect(n.index()).toBe(4);
      seeks[0].ok();
      await settle();
      expect(seeks.map((seek) => seek.index)).toEqual([1, 4]);
      seeks[1].ok();
      await settle();
      expect(seeks).toHaveLength(2);
      dispose();
    });

    it("ignores events from before the seek, then follows playback again", async () => {
      const { n, follow, sessionId, receive, started, seeks, dispose } = await playing();
      void n.step(1);
      void n.step(1);
      started(1);
      receive({ kind: "ended", sessionId, bookId: 7, index: 1 });
      expect(n.index()).toBe(2);
      expect(n.status()).toBe("preparing");
      expect(follow).toHaveBeenLastCalledWith(five[2]);
      await settle();
      // The new audio may be heard before the seek command answers.
      started(2);
      expect(n.status()).toBe("playing");
      seeks[0].ok();
      await settle();
      started(3);
      expect(n.index()).toBe(3);
      expect(follow).toHaveBeenLastCalledWith(five[3]);
      dispose();
    });

    it("returns to the last confirmed chunk when a seek fails", async () => {
      const { n, follow, seeks, dispose } = await playing();
      void n.step(1);
      await settle();
      void n.step(1);
      seeks[0].ok();
      await settle();
      seeks[1].fail();
      await settle();
      expect(n.index()).toBe(1);
      expect(follow).toHaveBeenLastCalledWith(five[1]);
      expect(n.status()).toBe("error");
      expect(n.error()).toContain("Seek failed.");
      dispose();
    });

    it("keeps the wanted chunk for a retry when its speech fails", async () => {
      const { n, sessionId, receive, seeks, dispose } = await playing();
      void n.step(1);
      void n.step(1);
      await settle();
      seeks[0].ok();
      await settle();
      // The queue names the last chunk that was heard, not the one that failed.
      receive({ kind: "error", sessionId, bookId: 7, index: 0, message: "No speech." });
      expect(n.index()).toBe(2);
      expect(n.status()).toBe("error");
      dispose();
    });

    it("seeks a session that is still starting only once it exists", async () => {
      const { controller: n, gateway, dispose } = setup();
      let begin = () => {};
      vi.mocked(gateway.start).mockImplementation(
        () => new Promise((resolve) => (begin = () => resolve(undefined))),
      );
      n.attachReader(book, five, 0, vi.fn());
      await n.loadProviders();
      void n.play();
      await settle();
      void n.step(1);
      await settle();
      expect(n.index()).toBe(1);
      expect(gateway.seek).not.toHaveBeenCalled();
      begin();
      await settle();
      expect(gateway.seek).toHaveBeenCalledWith(1);
      dispose();
    });

    it("speaks again after stepping away and back while a session starts", async () => {
      const { controller: n, gateway, receive, dispose } = setup();
      let begin = () => {};
      vi.mocked(gateway.start).mockImplementation(
        () => new Promise((resolve) => (begin = () => resolve(undefined))),
      );
      n.attachReader(book, five, 0, vi.fn());
      await n.loadProviders();
      void n.play();
      await settle();
      const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
      receive({ kind: "started", sessionId, bookId: 7, index: 0 });
      void n.step(1);
      void n.step(-1);
      begin();
      await settle();
      // The first chunk already reported its start, so only a seek can confirm it.
      expect(gateway.seek).toHaveBeenCalledWith(0);
      dispose();
    });

    it("leaves an unfinished seek behind when another start replaces the session", async () => {
      const { n, gateway, seeks, dispose } = await playing();
      void n.step(1);
      await settle();
      await n.readFromHere(3);
      void n.step(1);
      await settle();
      expect(n.index()).toBe(4);
      expect(seeks.map((seek) => seek.index)).toEqual([1, 4]);
      seeks[0].fail();
      await settle();
      expect(n.index()).toBe(4);
      expect(n.status()).toBe("preparing");
      expect(gateway.start).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it("shows structured errors, preserves the affected chunk, and retries deliberately", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    receive({
      kind: "error",
      sessionId,
      bookId: 7,
      index: 1,
      message: "Output device disconnected",
    });
    expect(n.status()).toBe("error");
    expect(n.index()).toBe(1);
    expect(n.error()).toBe("Output device disconnected");
    expect(gateway.start).toHaveBeenCalledOnce();
    vi.mocked(gateway.start).mockRejectedValueOnce({ kind: "tts", message: "Install the voice" });
    await n.retry();
    expect(n.error()).toBe("Install the voice");
    expect(vi.mocked(gateway.start).mock.calls[1][0].index).toBe(1);
    dispose();
  });
});

describe("voice selection persistence", () => {
  it("restores a remembered voice and persists a new choice", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.providers).mockResolvedValue([
      {
        id: "piper",
        name: "Piper",
        available: true,
        reason: null,
        voices: [
          { id: "english", name: "English", language: "en-US" },
          { id: "spanish", name: "Spanish", language: "es-MX" },
        ],
        rateMin: 0.75,
        rateMax: 2.5,
      },
    ]);
    vi.mocked(gateway.settings).mockResolvedValue({ voice: "spanish", rate: 1.2 });
    await n.loadProviders();
    expect(n.voice()).toBe("spanish");
    expect(n.rate()).toBe(1.2);

    await n.selectVoice("english");
    expect(n.voice()).toBe("english");
    expect(gateway.saveSettings).toHaveBeenCalledWith("english", 1.2);
    expect(gateway.setVoice).not.toHaveBeenCalled();

    n.attachReader(book, chunks, 0, vi.fn());
    await n.play();
    await n.selectVoice("spanish");
    expect(gateway.setVoice).toHaveBeenCalledWith("spanish", 1.2);
    expect(gateway.saveSettings).toHaveBeenLastCalledWith("spanish", 1.2);
    dispose();
  });
});

describe("speaking-rate limits follow the provider owning the current voice", () => {
  const firstProvider = {
    id: "piper",
    name: "Piper",
    available: true,
    reason: null,
    voices: [{ id: "en", name: "English", language: "en-US" }],
    rateMin: 0.5,
    rateMax: 1.5,
  };
  const secondProvider = {
    id: "kokoro",
    name: "Kokoro",
    available: true,
    reason: null,
    voices: [{ id: "af", name: "Ada", language: "en-US" }],
    rateMin: 1,
    rateMax: 4,
  };

  function twoProviderSetup() {
    const gateway: NarrationGateway = {
      listen: vi.fn(async () => () => undefined),
      providers: vi.fn(async () => [firstProvider, secondProvider]),
      start: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      seek: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      setVoice: vi.fn(async () => undefined),
      settings: vi.fn(async () => ({ voice: "af", rate: null })),
      saveSettings: vi.fn(async () => undefined),
      setVolume: vi.fn(async () => undefined),
      setVolumeLimit: vi.fn(async () => undefined),
      setEnhancement: vi.fn(async () => undefined),
    };
    return createRoot((dispose) => {
      const controller = createNarration({ gateway });
      return { controller, gateway, dispose };
    });
  }

  it("accepts and persists rates within the owning provider's range and rejects rates only the first provider supports", async () => {
    const { controller: n, gateway, dispose } = twoProviderSetup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    // The chosen voice belongs to the second provider, not the first registry entry.
    expect(n.voice()).toBe("af");
    await n.play();

    // Accepted: 3 is inside the second provider [1, 4] but outside the first [0.5, 1.5].
    await n.setSpeakingRate(3);
    expect(n.error()).toBeUndefined();
    expect(n.rate()).toBe(3);
    expect(gateway.setVoice).toHaveBeenLastCalledWith("af", 3);
    expect(gateway.saveSettings).toHaveBeenLastCalledWith("af", 3);
    const savedAfterAccept = vi.mocked(gateway.saveSettings).mock.calls.length;
    const setVoiceAfterAccept = vi.mocked(gateway.setVoice).mock.calls.length;

    // Rejected: 0.75 is inside the first provider [0.5, 1.5] but below the owning provider min 1.
    await n.setSpeakingRate(0.75);
    expect(n.error()).toBe("This voice does not support that speaking rate.");
    expect(n.rate()).toBe(3);
    expect(vi.mocked(gateway.saveSettings).mock.calls.length).toBe(savedAfterAccept);
    expect(vi.mocked(gateway.setVoice).mock.calls.length).toBe(setVoiceAfterAccept);
    dispose();
  });
});

describe("disabled providers never own narration settings", () => {
  const piper: NarrationProvider = {
    id: "piper",
    name: "Piper",
    available: true,
    reason: null,
    voices: [{ id: "en", name: "English", language: "en-US" }],
    rateMin: 0.5,
    rateMax: 1.5,
  };
  const kokoro: NarrationProvider = {
    id: "kokoro",
    name: "Kokoro",
    available: true,
    reason: null,
    voices: [{ id: "af", name: "Ada", language: "en-US" }],
    rateMin: 1,
    rateMax: 4,
  };
  const disabledCloud: NarrationProvider = {
    id: "cloud",
    name: "Cloud",
    available: false,
    reason: "unsupported platform",
    voices: [{ id: "ghost", name: "Ghost", language: "en-US" }],
    rateMin: 0.1,
    rateMax: 9,
  };
  const disabledCloudClaimsAf: NarrationProvider = {
    ...disabledCloud,
    voices: [{ id: "af", name: "Ghost Ada", language: "en-US" }],
  };

  function providerSetup(providers: NarrationProvider[], settings: VoiceSettings) {
    const gateway: NarrationGateway = {
      listen: vi.fn(async () => () => undefined),
      providers: vi.fn(async () => providers),
      start: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      seek: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      setVoice: vi.fn(async () => undefined),
      settings: vi.fn(async () => settings),
      saveSettings: vi.fn(async () => undefined),
      setVolume: vi.fn(async () => undefined),
      setVolumeLimit: vi.fn(async () => undefined),
      setEnhancement: vi.fn(async () => undefined),
    };
    return createRoot((dispose) => {
      const controller = createNarration({ gateway });
      return { controller, gateway, dispose };
    });
  }

  it("restores a saved rate only inside the owning provider's range", async () => {
    const inside = providerSetup([piper, kokoro], { voice: "af", rate: 3.5 });
    await inside.controller.loadProviders();
    expect(inside.controller.voice()).toBe("af");
    expect(inside.controller.rate()).toBe(3.5);
    inside.dispose();

    // 0.6 fits Piper [0.5, 1.5], but Piper does not own "af"; Kokoro [1, 4] refuses it.
    const outside = providerSetup([piper, kokoro], { voice: "af", rate: 0.6 });
    await outside.controller.loadProviders();
    expect(outside.controller.voice()).toBe("af");
    expect(outside.controller.rate()).toBe(1);
    outside.dispose();
  });

  it("never restores a voice or rate owned only by a disabled provider", async () => {
    const { controller: n, dispose } = providerSetup([disabledCloud, piper, kokoro], {
      voice: "ghost",
      rate: 3,
    });
    await n.loadProviders();
    expect(n.voice()).toBe("en");
    expect(n.rate()).toBe(1);
    dispose();
  });

  it("ignores a saved rate that only a disabled namesake of the owning voice accepts", async () => {
    // Kokoro installs "af"; the disabled provider claims the same id with [0.1, 9].
    const { controller: n, dispose } = providerSetup([disabledCloudClaimsAf, piper, kokoro], {
      voice: "af",
      rate: 0.5,
    });
    await n.loadProviders();
    expect(n.voice()).toBe("af");
    expect(n.rate()).toBe(1);
    dispose();
  });

  it("selects and starts with the available owner when a disabled provider claims the same voice", async () => {
    const {
      controller: n,
      gateway,
      dispose,
    } = providerSetup([disabledCloudClaimsAf, piper, kokoro], { voice: null, rate: null });
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.selectVoice("af");
    expect(n.error()).toBeUndefined();
    expect(gateway.saveSettings).toHaveBeenLastCalledWith("af", 1);
    await n.play();
    const starts = vi.mocked(gateway.start).mock.calls;
    expect(starts[starts.length - 1]?.[0]).toMatchObject({
      provider: "kokoro",
      voice: "af",
      rate: 1,
    });
    dispose();
  });

  it("rejects start and selection for a voice only a disabled provider claims", async () => {
    const { controller: n, dispose } = providerSetup([disabledCloud], { voice: null, rate: null });
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    expect(n.error()).toBe("Install a voice to start narration.");
    await n.selectVoice("ghost");
    expect(n.error()).toBe("Install this voice before selecting it.");
    dispose();
  });
});

describe("voice settings when no voice is installed", () => {
  it("keeps the local rate without persisting an uninstalled voice", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.providers).mockResolvedValue([
      {
        id: "piper",
        name: "Piper",
        available: true,
        reason: null,
        voices: [],
        rateMin: 0.75,
        rateMax: 2.5,
      },
    ]);
    await n.loadProviders();
    await n.setSpeakingRate(1.1);
    expect(n.rate()).toBe(1.1);
    expect(gateway.saveSettings).not.toHaveBeenCalled();
    expect(n.error()).toBeUndefined();
    dispose();
  });
});

describe("changing the voice when nothing is playing any more", () => {
  async function playing() {
    const context = setup();
    const { controller: n, gateway } = context;
    const [piper] = await gateway.providers();
    vi.mocked(gateway.providers).mockResolvedValue([
      piper,
      {
        ...piper,
        id: "kokoro",
        name: "Kokoro",
        voices: [{ id: "bella", name: "Bella", language: "en-US" }],
      },
    ]);
    vi.mocked(gateway.settings).mockResolvedValue({ voice: "bella", rate: 1 });
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    const send = (kind: NarrationEvent["kind"], index: number) =>
      context.receive({ kind, sessionId, bookId: 7, index, message: "Model files are missing" });
    send("started", 0);
    return { ...context, send };
  }

  it("restarts the failed sentence with the newly chosen voice", async () => {
    const { controller: n, gateway, send, dispose } = await playing();
    send("error", 1);
    await n.selectVoice("english");
    // The failed queue is stopped, so a live voice change would stay silent.
    expect(gateway.setVoice).not.toHaveBeenCalled();
    expect(vi.mocked(gateway.start).mock.calls[1][0]).toMatchObject({
      provider: "piper",
      voice: "english",
      index: 1,
    });
    expect(n.status()).toBe("preparing");
    expect(n.error()).toBeUndefined();
    dispose();
  });

  it("restarts the failed sentence when the speed changes", async () => {
    const { controller: n, gateway, send, dispose } = await playing();
    send("error", 1);
    await n.setSpeakingRate(2);
    expect(vi.mocked(gateway.start).mock.calls[1][0]).toMatchObject({ index: 1, rate: 2 });
    dispose();
  });

  it("restarts at the next requested sentence after a failure", async () => {
    const { controller: n, gateway, send, dispose } = await playing();
    send("error", 1);
    await n.step(-1);
    expect(gateway.seek).not.toHaveBeenCalled();
    expect(vi.mocked(gateway.start).mock.calls[1][0].index).toBe(0);
    dispose();
  });

  it("stays paused after a failure while paused, then plays the new voice", async () => {
    const { controller: n, gateway, send, dispose } = await playing();
    await n.pause();
    send("error", 1);
    await n.selectVoice("english");
    expect(n.status()).toBe("paused");
    expect(n.error()).toBeUndefined();
    expect(gateway.start).toHaveBeenCalledOnce();
    await n.play();
    expect(gateway.resume).not.toHaveBeenCalled();
    expect(vi.mocked(gateway.start).mock.calls[1][0]).toMatchObject({ voice: "english", index: 1 });
    dispose();
  });

  it("starts a new queue when pausing and playing after a failure", async () => {
    const { controller: n, gateway, send, dispose } = await playing();
    send("error", 1);
    await n.pause();
    await n.play();
    expect(gateway.resume).not.toHaveBeenCalled();
    expect(vi.mocked(gateway.start).mock.calls[1][0].index).toBe(1);
    dispose();
  });

  it("does not report progress after the book has ended", async () => {
    const { controller: n, send, dispose } = await playing();
    send("ended", 1);
    await n.selectVoice("english");
    expect(n.status()).toBe("ended");
    await n.setSpeakingRate(2);
    expect(n.status()).toBe("ended");
    dispose();
  });
});

describe("choosing where Play starts", () => {
  it("starts at the chosen sentence before anything was played", async () => {
    const { controller: n, gateway, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    n.chooseStart(1);
    expect(gateway.start).not.toHaveBeenCalled();
    await n.play();
    expect(vi.mocked(gateway.start).mock.calls[0][0].index).toBe(1);
    dispose();
  });

  it("replaces the paused position once the old queue has stopped", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    await n.pause();
    let stopped = () => {};
    vi.mocked(gateway.stop).mockReturnValue(
      new Promise<void>((resolve) => {
        stopped = resolve;
      }),
    );
    n.chooseStart(1);
    // A late event of the replaced queue must not move the chosen start.
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    expect(n.index()).toBe(1);
    const playing = n.play();
    await Promise.resolve();
    await Promise.resolve();
    expect(gateway.start).toHaveBeenCalledOnce();
    stopped();
    await playing;
    expect(gateway.resume).not.toHaveBeenCalled();
    expect(vi.mocked(gateway.start).mock.calls[1][0].index).toBe(1);
    dispose();
  });

  it("starts at the chosen sentence after the book has ended", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    receive({ kind: "ended", sessionId, bookId: 7, index: 1 });
    n.chooseStart(1);
    await n.play();
    expect(vi.mocked(gateway.start).mock.calls[1][0].index).toBe(1);
    dispose();
  });

  it("leaves active playback alone", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    n.chooseStart(1);
    expect(n.index()).toBe(0);
    expect(n.status()).toBe("playing");
    expect(gateway.stop).not.toHaveBeenCalled();
    dispose();
  });
});

describe("playback volume", () => {
  it("updates the volume signal at once and sends the new value", async () => {
    const { controller: n, gateway, dispose } = setup();
    let finish = () => {};
    vi.mocked(gateway.setVolume).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = n.setVolume(0.4);
    expect(n.volume()).toBe(0.4);
    expect(gateway.setVolume).toHaveBeenCalledWith(0.4);
    finish();
    await pending;
    dispose();
  });

  it("restores the last saved volume and reports a failure", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.settings).mockResolvedValue({ voice: null, rate: null, volume: 0.6 });
    await n.loadProviders();
    expect(n.volume()).toBe(0.6);
    vi.mocked(gateway.setVolume).mockRejectedValueOnce(new Error("volume rejected"));
    await n.setVolume(0.2);
    expect(n.volume()).toBe(0.6);
    expect(n.error()).toBe("volume rejected");
    dispose();
  });

  it("keeps showing that audio plays when a change fails", async () => {
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    vi.mocked(gateway.setVolume).mockRejectedValueOnce(new Error("not saved"));
    await n.setVolume(0.2);
    expect([n.status(), n.error()]).toEqual(["playing", "not saved"]);
    vi.mocked(gateway.setEnhancement).mockRejectedValueOnce(new Error("no change"));
    await n.setEnhancement("off");
    expect([n.status(), n.error()]).toEqual(["playing", "no change"]);
    dispose();
  });

  const loud = { voice: null, rate: null, volume: 1.8, volumeLimit: 2 };

  it("goes up to the stored limit, and to 100% without one", async () => {
    const { controller: n, gateway, dispose } = setup();
    await n.setVolume(1.5);
    expect(gateway.setVolume).not.toHaveBeenCalled();
    expect(n.error()).toBe("Choose a volume between 0 and 100 percent.");

    vi.mocked(gateway.settings).mockResolvedValue(loud);
    await n.loadProviders();
    expect([n.volume(), n.volumeLimit()]).toEqual([1.8, 2]);
    await n.setVolume(1.5);
    expect(gateway.setVolume).toHaveBeenCalledWith(1.5);

    vi.mocked(gateway.settings).mockResolvedValue({ ...loud, volume: 0.5, volumeLimit: 7 });
    await n.loadProviders();
    expect([n.volume(), n.volumeLimit()]).toEqual([0.5, 1]);
    dispose();
  });

  it("lowers a louder volume with the limit and keeps it lowered", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.settings).mockResolvedValue(loud);
    await n.loadProviders();
    const saving = n.setVolumeLimit(1.5);
    expect([n.volume(), n.volumeLimit()]).toEqual([1.5, 1.5]);
    expect(await saving).toBe(true);
    expect(await n.setVolumeLimit(2)).toBe(true);
    expect([n.volume(), n.volumeLimit()]).toEqual([1.5, 2]);
    // The library lowered the volume itself; no second command repeats it.
    expect(gateway.setVolume).not.toHaveBeenCalled();
    dispose();
  });

  it("restores the limit and the volume when a limit cannot be saved", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.settings).mockResolvedValue(loud);
    await n.loadProviders();
    vi.mocked(gateway.setVolumeLimit).mockRejectedValue(new Error("not saved"));
    expect(await n.setVolumeLimit(1)).toBe(false);
    expect([n.volume(), n.volumeLimit(), n.error()]).toEqual([1.8, 2, "not saved"]);

    // A failed choice must not leave its mark on the one that follows it.
    vi.mocked(gateway.setVolumeLimit).mockRejectedValueOnce(new Error("not saved"));
    vi.mocked(gateway.setVolumeLimit).mockResolvedValueOnce(undefined);
    await Promise.all([n.setVolumeLimit(1), n.setVolumeLimit(1.5)]);
    expect([n.volume(), n.volumeLimit()]).toEqual([1.5, 1.5]);
    dispose();
  });

  it("loads the stored volume and defaults to full volume when missing", async () => {
    const stored = setup();
    vi.mocked(stored.gateway.settings).mockResolvedValue({
      voice: null,
      rate: null,
      volume: 0.8,
    });
    await stored.controller.loadProviders();
    expect(stored.controller.volume()).toBe(0.8);
    expect(stored.gateway.setVolume).not.toHaveBeenCalled();
    stored.dispose();

    const missing = setup();
    await missing.controller.loadProviders();
    expect(missing.controller.volume()).toBe(1);
    missing.dispose();
  });
});

describe("rapid steps during a running seek", () => {
  it("keeps following after stepping away and back while the target started", async () => {
    const six = [0, 1, 2, 3, 4, 5].map((i) => ({
      section: "s",
      start: i * 10,
      end: i * 10 + 2,
      text: `c${i}`,
      quote: `c${i}`,
    }));
    const { controller: n, gateway, receive, dispose } = setup();
    n.attachReader(book, six, 2, vi.fn());
    await n.loadProviders();
    await n.play();
    const sessionId = vi.mocked(gateway.start).mock.calls[0][0].sessionId;
    const started = (index: number) => receive({ kind: "started", sessionId, bookId: 7, index });
    started(2);
    let release = () => {};
    vi.mocked(gateway.seek).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const running = n.step(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    void n.step(1);
    started(3);
    void n.step(-1);
    release();
    await running;
    // A second seek makes the queue replay the target.
    if (vi.mocked(gateway.seek).mock.calls.length > 1) started(3);
    started(4);
    expect(n.index()).toBe(4);
    dispose();
  });
});

describe("voice enhancement", () => {
  async function playing() {
    const context = setup();
    const { controller: n, gateway } = context;
    n.attachReader(book, chunks, 0, vi.fn());
    await n.loadProviders();
    await n.play();
    const { sessionId } = vi.mocked(gateway.start).mock.calls[0][0];
    const started = (index: number) =>
      context.receive({ kind: "started", sessionId, bookId: 7, index });
    started(0);
    return { ...context, started };
  }

  it("is on by default and follows the stored choice", async () => {
    const missing = setup();
    await missing.controller.loadProviders();
    expect(missing.controller.enhancement()).toBe("on");
    missing.dispose();

    const stored = setup();
    vi.mocked(stored.gateway.settings).mockResolvedValue({ enhancement: "off" });
    await stored.controller.loadProviders();
    expect(stored.controller.enhancement()).toBe("off");
    expect(stored.gateway.setEnhancement).not.toHaveBeenCalled();
    stored.dispose();
  });

  it("changes at once and sends rapid changes one at a time in order", async () => {
    const { controller: n, gateway, dispose } = setup();
    const finish: Array<() => void> = [];
    vi.mocked(gateway.setEnhancement).mockImplementation(
      () => new Promise<void>((resolve) => finish.push(resolve)),
    );
    const off = n.setEnhancement("off");
    expect(n.enhancement()).toBe("off");
    const on = n.setEnhancement("boost");
    expect(n.enhancement()).toBe("boost");
    await vi.waitFor(() => expect(gateway.setEnhancement).toHaveBeenCalledTimes(1));
    finish[0]();
    await off;
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1]();
    await on;
    expect(vi.mocked(gateway.setEnhancement).mock.calls).toEqual([["off"], ["boost"]]);
    expect(n.enhancement()).toBe("boost");
    dispose();
  });

  it("restores the saved choice and reports a failure", async () => {
    const { controller: n, gateway, dispose } = setup();
    vi.mocked(gateway.setEnhancement).mockRejectedValueOnce(new Error("not saved"));
    await n.setEnhancement("off");
    expect(n.enhancement()).toBe("on");
    expect(n.error()).toBe("not saved");
    dispose();
  });

  it("stays playing when the changed sentence starts before the change is confirmed", async () => {
    const { controller: n, gateway, started, dispose } = await playing();
    vi.mocked(gateway.setEnhancement).mockImplementation(async () => {
      expect(n.status()).toBe("preparing");
      started(0);
    });
    await n.setEnhancement("off");
    expect(n.status()).toBe("playing");
    dispose();
  });

  it("keeps a paused narration paused", async () => {
    const { controller: n, dispose } = await playing();
    await n.pause();
    await n.setEnhancement("off");
    expect(n.status()).toBe("paused");
    dispose();
  });

  it("does the same for a cached sentence after a speed or voice change", async () => {
    const { controller: n, gateway, started, dispose } = await playing();
    vi.mocked(gateway.setVoice).mockImplementation(async () => started(0));
    await n.setSpeakingRate(1.5);
    expect(n.status()).toBe("playing");
    await n.selectVoice("english");
    expect(n.status()).toBe("playing");
    dispose();
  });
});

describe("chunk checkpoints", () => {
  it("saves an EPUB sentence as the selected one, so reopening highlights it", () => {
    const chunk = { section: "one.xhtml", start: 7, end: 14, text: "Second." };
    expect(JSON.parse(chunkLocator("hash", chunk))).toEqual({
      kind: "epub-text",
      hash: "hash",
      section: "one.xhtml",
      offset: 7,
      quote: "Second.",
      selected: true,
    });
  });

  it("keeps the checkpoint a format provides", () => {
    const chunk = { section: "2", start: 0, end: 4, text: "Page", locator: "ready" };
    expect(chunkLocator("hash", chunk)).toBe("ready");
  });
});

describe("commands that arrive while another one is still running", () => {
  function deferred() {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  /** The first book playing its first chunk. */
  async function playing() {
    const it = setup();
    it.controller.attachReader(book, chunks, 0, vi.fn());
    await it.controller.loadProviders();
    await it.controller.play();
    const { sessionId } = vi.mocked(it.gateway.start).mock.calls[0][0];
    it.receive({ kind: "started", sessionId, bookId: 7, index: 0 });
    vi.mocked(it.gateway.start).mockClear();
    return { ...it, sessionId };
  }

  it("starts another book only after the first one has stopped", async () => {
    const { controller: n, gateway, dispose } = await playing();
    const stop = deferred();
    vi.mocked(gateway.stop).mockReturnValueOnce(stop.promise);
    n.attachReader(otherBook, chunks, 0, vi.fn());
    const play = n.play();
    await new Promise((done) => setTimeout(done));
    expect(gateway.start).not.toHaveBeenCalled();
    stop.resolve();
    await play;
    expect(vi.mocked(gateway.start).mock.calls[0][0].bookId).toBe(8);
    dispose();
  });

  it("never plays after a pause made before the start was sent", async () => {
    const { controller: n, gateway, dispose } = await playing();
    await n.pause();
    vi.mocked(gateway.pause).mockClear();
    const stop = deferred();
    vi.mocked(gateway.stop).mockReturnValueOnce(stop.promise);
    n.chooseStart(1);
    const play = n.play();
    await n.pause();
    expect(n.status()).toBe("paused");
    stop.resolve();
    await play;
    expect(gateway.start).not.toHaveBeenCalled();
    // No session exists yet, so there is nothing to pause.
    expect(gateway.pause).not.toHaveBeenCalled();
    await n.play();
    expect(vi.mocked(gateway.start).mock.calls[0][0].index).toBe(1);
    expect(n.status()).toBe("preparing");
    dispose();
  });

  it("stays paused when the pause comes before the resume is confirmed", async () => {
    const { controller: n, gateway, dispose } = await playing();
    await n.pause();
    const resume = deferred();
    vi.mocked(gateway.resume).mockReturnValueOnce(resume.promise);
    const play = n.play();
    await n.pause();
    resume.resolve();
    await play;
    expect(n.status()).toBe("paused");
    dispose();
  });

  it("starts with a voice speed chosen before the start was sent", async () => {
    const { controller: n, gateway, dispose } = await playing();
    await n.pause();
    const stop = deferred();
    vi.mocked(gateway.stop).mockReturnValueOnce(stop.promise);
    n.chooseStart(1);
    const play = n.play();
    await n.setSpeakingRate(2);
    expect(gateway.setVoice).not.toHaveBeenCalled();
    stop.resolve();
    await play;
    expect(vi.mocked(gateway.start).mock.calls[0][0]).toMatchObject({ index: 1, rate: 2 });
    dispose();
  });

  it("ignores the answer to a pause of a session that was replaced", async () => {
    const { controller: n, gateway, dispose } = await playing();
    const pause = deferred();
    vi.mocked(gateway.pause).mockReturnValueOnce(pause.promise);
    const paused = n.pause();
    await n.readFromHere(1);
    pause.resolve();
    await paused;
    expect(n.status()).toBe("preparing");
    dispose();
  });
});
