import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { DISMISS_POPOVERS } from "../components/ui/popover";
import { NarrationBar } from "./NarrationBar";
import {
  createNarration,
  type NarrationController,
  type NarrationEvent,
  type NarrationGateway,
} from "./narration";

const silentGateway = (): NarrationGateway => ({
  listen: async () => () => undefined,
  providers: async () => [],
  start: async () => undefined,
  pause: async () => undefined,
  resume: async () => undefined,
  seek: async () => undefined,
  stop: async () => undefined,
  setVoice: async () => undefined,
  settings: async () => ({ voice: null, rate: null, volume: null }),
  saveSettings: async () => undefined,
  setVolume: async () => undefined,
  setVolumeLimit: async () => undefined,
  setEnhancement: async () => undefined,
});

const piper = {
  id: "piper",
  name: "Piper",
  available: true,
  voices: [{ id: "english", name: "English", language: "en-US" }],
  rateMin: 0.75,
  rateMax: 2.5,
};

describe("global narration controls", () => {
  it("asks where to play from after browsing and returns focus on Escape", async () => {
    const start = vi.fn(async () => undefined);
    const provider = {
      id: "piper",
      name: "Piper",
      available: true,
      voices: [{ id: "english", name: "English", language: "en-US" }],
      rateMin: 0.75,
      rateMax: 2.5,
    };
    const gateway = { ...silentGateway(), start, providers: async () => [provider] };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      n.attachReader(
        { id: 7, title: "A quiet book", contentHash: "test" },
        [
          { section: "one", start: 0, end: 6, text: "First." },
          { section: "two", start: 0, end: 7, text: "Second." },
        ],
        0,
        () => undefined,
        () => ({ first: 1, shows: (index) => index === 1 }),
      );
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    const play = screen.getByRole("button", { name: "Play narration" });
    fireEvent.click(play);
    const question = await screen.findByRole("dialog", { name: "Where should narration start?" });
    const here = within(question).getByRole("button", { name: "Play from this page" });
    expect(document.activeElement).toBe(here);
    expect(within(question).getByRole("button", { name: "Continue from passage 1" })).toBeTruthy();
    fireEvent.keyDown(here, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(play);
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(play);
    fireEvent.click(await screen.findByRole("button", { name: "Play from this page" }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("groups playback separately from settings and reports honest chunk progress", async () => {
    let receive: (event: NarrationEvent) => void = () => undefined;
    const gateway: NarrationGateway = {
      ...silentGateway(),
      listen: async (handler) => {
        receive = handler;
        return () => undefined;
      },
      providers: async () => [
        {
          id: "piper",
          name: "Piper",
          available: true,
          voices: [{ id: "english", name: "English", language: "en-US" }],
          rateMin: 0.75,
          rateMax: 2.5,
        },
      ],
      start: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      seek: vi.fn(async () => undefined),
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      n.attachReader(
        { id: 7, title: "A quiet book", contentHash: "test" },
        [
          { section: "one", start: 0, end: 6, text: "First." },
          { section: "one", start: 7, end: 14, text: "Second." },
        ],
        0,
        () => undefined,
      );
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    const transport = screen.getByRole("group", { name: "Playback controls" });
    await fireEvent.click(within(transport).getByRole("button", { name: "Play narration" }));
    expect(screen.getByText("Preparing audio…")).toBeInTheDocument();
    const request = vi.mocked(gateway.start).mock.calls[0][0];
    receive({ kind: "started", sessionId: request.sessionId, bookId: 7, index: 0 });
    expect(screen.getByText("Playing")).toBeInTheDocument();
    expect(screen.getByLabelText("Reading progress")).toHaveAttribute("max", "2");
    expect(screen.getByText("Passage 1 of 2")).toBeInTheDocument();
    await fireEvent.click(within(transport).getByRole("button", { name: "Pause narration" }));
    expect(gateway.pause).toHaveBeenCalledOnce();
    expect(screen.getByText("Paused")).toBeInTheDocument();
    await fireEvent.click(within(transport).getByRole("button", { name: "Next chunk" }));
    expect(gateway.seek).toHaveBeenCalledWith(1);
    expect(screen.getByText("Passage 2 of 2")).toBeInTheDocument();
    expect(within(transport).getByRole("button", { name: "Next chunk" })).toBeDisabled();
    await fireEvent.click(within(transport).getByRole("button", { name: "Previous chunk" }));
    expect(gateway.seek).toHaveBeenLastCalledWith(0);
    expect(screen.getByText("Passage 1 of 2")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    await fireEvent.change(screen.getByRole("slider", { name: "Speaking rate" }), {
      target: { value: "1.25" },
    });
    await vi.waitFor(() => expect(n.rate()).toBe(1.25));
    expect(screen.queryByText("preparing")).toBeNull();
    expect(screen.queryByRole("slider", { name: /timeline|seek/i })).toBeNull();
  });

  it("drives speaking-rate slider bounds from the available provider owning the current voice", async () => {
    const gateway: NarrationGateway = {
      ...silentGateway(),
      providers: async () => [
        {
          id: "piper",
          name: "Piper",
          available: true,
          voices: [{ id: "en", name: "English", language: "en-US" }],
          rateMin: 0.5,
          rateMax: 1.5,
        },
        {
          id: "kokoro",
          name: "Kokoro",
          available: true,
          voices: [{ id: "af", name: "Ada", language: "en-US" }],
          rateMin: 1,
          rateMax: 4,
        },
      ],
      settings: async () => ({ voice: "af", rate: null }),
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    // The chosen voice belongs to the second provider, not the first registry entry.
    expect(n.voice()).toBe("af");
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    const slider = screen.getByRole("slider", { name: "Speaking rate" });
    // Bounds come from the owning provider [1, 4], not the first provider [0.5, 1.5].
    expect(slider).toHaveAttribute("min", "1");
    expect(slider).toHaveAttribute("max", "4");
  });

  it("takes rate bounds and the voice label from the available owner, not a disabled namesake", async () => {
    const gateway: NarrationGateway = {
      ...silentGateway(),
      providers: async () => [
        {
          id: "cloud",
          name: "Cloud",
          available: false,
          reason: "unsupported platform",
          voices: [{ id: "af", name: "Ghost Ada", language: "en-US" }],
          rateMin: 0.1,
          rateMax: 9,
        },
        {
          id: "kokoro",
          name: "Kokoro",
          available: true,
          voices: [{ id: "af", name: "Ada", language: "en-US" }],
          rateMin: 1,
          rateMax: 4,
        },
      ],
      settings: async () => ({ voice: "af", rate: null }),
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    const slider = screen.getByRole("slider", { name: "Speaking rate" });
    expect(slider).toHaveAttribute("min", "1");
    expect(slider).toHaveAttribute("max", "4");
    expect(screen.getByText("Ada")).toBeInTheDocument();
    expect(screen.queryByText("Ghost Ada")).toBeNull();
    n.dispose();
  });

  it("offers in-app voice setup without developer commands", async () => {
    const voices = vi.fn();
    render(() => (
      <NarrationBar narration={createNarration({ gateway: silentGateway() })} onVoices={voices} />
    ));
    await fireEvent.click(screen.getByRole("button", { name: "Install voice" }));
    expect(voices).toHaveBeenCalledOnce();
    expect(screen.queryByText(/cargo|bun run|copy.*model/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Play narration" })).toBeDisabled();
  });

  it("enhances by default, and boosts only an enhanced voice", async () => {
    const gateway: NarrationGateway = { ...silentGateway(), setEnhancement: vi.fn(async () => {}) };
    render(() => (
      <NarrationBar narration={createNarration({ gateway })} onVoices={() => undefined} />
    ));
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    const enhance = screen.getByRole("checkbox", { name: "Enhance voice" });
    const boost = screen.getByRole("checkbox", { name: "Voice boost" });
    const shown = () => [enhance, boost].map((box) => (box as HTMLInputElement).checked);
    expect(shown()).toEqual([true, false]);
    await fireEvent.click(boost);
    expect(shown()).toEqual([true, true]);
    // Without the enhancement there is nothing to boost.
    await fireEvent.click(enhance);
    expect(shown()).toEqual([false, false]);
    await fireEvent.click(boost);
    expect(shown()).toEqual([true, true]);
    await fireEvent.click(boost);
    expect(shown()).toEqual([true, false]);
    await vi.waitFor(() =>
      expect(vi.mocked(gateway.setEnhancement).mock.calls).toEqual([
        ["boost"],
        ["off"],
        ["boost"],
        ["on"],
      ]),
    );
  });

  it("lets the volume slider go up to the limit", async () => {
    let n!: NarrationController;
    render(() => {
      n = createNarration({
        gateway: { ...silentGateway(), settings: async () => ({ volume: 1.75, volumeLimit: 2 }) },
      });
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    const slider = screen.getByRole("slider", { name: "Volume" });
    expect(slider).toHaveAttribute("max", "100");
    await n.loadProviders();
    expect(slider).toHaveAttribute("max", "200");
    expect(slider).toHaveValue("175");
    await n.setVolumeLimit(1.5);
    expect(slider).toHaveValue("150");
    expect(screen.getByText("150%")).toBeInTheDocument();
    n.dispose();
  });

  it("updates volume while dragging and sends only the first and newest values", async () => {
    const pending: Array<() => void> = [];
    const gateway: NarrationGateway = {
      ...silentGateway(),
      settings: async () => ({ voice: null, rate: null, volume: 0.5 }),
      setVolume: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      ),
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    await fireEvent.click(screen.getByRole("button", { name: "Playback settings" }));
    const slider = screen.getByRole("slider", { name: "Volume" });
    expect(slider).toHaveAttribute("min", "0");
    expect(slider).toHaveAttribute("max", "100");
    expect(slider).toHaveAttribute("step", "5");
    expect(screen.getByText("50%")).toBeInTheDocument();

    await fireEvent.input(slider, { target: { value: "60" } });
    expect(gateway.setVolume).toHaveBeenCalledTimes(1);
    expect(gateway.setVolume).toHaveBeenCalledWith(0.6);
    expect(screen.getByText("60%")).toBeInTheDocument();

    await fireEvent.input(slider, { target: { value: "70" } });
    await fireEvent.input(slider, { target: { value: "80" } });
    expect(gateway.setVolume).toHaveBeenCalledTimes(1);
    expect(screen.getByText("80%")).toBeInTheDocument();

    pending[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gateway.setVolume).toHaveBeenCalledTimes(2);
    expect(gateway.setVolume).toHaveBeenLastCalledWith(0.8);
    expect(screen.getByText("80%")).toBeInTheDocument();

    pending[1]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(n.volume()).toBe(0.8);
    n.dispose();
  });

  it("dismisses playback settings on Escape from anywhere and on a book-frame interaction", async () => {
    render(() => (
      <NarrationBar
        narration={createNarration({ gateway: silentGateway() })}
        onVoices={() => undefined}
      />
    ));
    const trigger = screen.getByRole("button", { name: "Playback settings" });
    await fireEvent.click(trigger);
    expect(screen.getByRole("region", { name: "Playback settings" })).toBeInTheDocument();
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Playback settings" })).toBeNull();
    expect(trigger).toHaveFocus();

    await fireEvent.click(trigger);
    document.dispatchEvent(new Event(DISMISS_POPOVERS));
    expect(screen.queryByRole("region", { name: "Playback settings" })).toBeNull();
  });

  it("keeps the transport controls icon-only while naming them for assistive tech", () => {
    render(() => (
      <NarrationBar
        narration={createNarration({ gateway: silentGateway() })}
        onVoices={() => undefined}
      />
    ));
    for (const name of ["Previous chunk", "Play narration", "Next chunk", "Close audio player"]) {
      const control = screen.getByRole("button", { name });
      expect(control.textContent?.trim()).toBe("");
      expect(control.querySelector("svg")).not.toBeNull();
      expect(control.getAttribute("title")).toBe(name);
    }
  });

  it("closes the audio player from its X, stopping sound and keeping the place", async () => {
    const stop = vi.fn(async () => undefined);
    const gateway: NarrationGateway = {
      ...silentGateway(),
      providers: async () => [piper],
      start: vi.fn(async () => undefined),
      stop,
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      n.attachReader(
        { id: 7, title: "A quiet book", contentHash: "test" },
        [
          { section: "one", start: 0, end: 6, text: "First." },
          { section: "one", start: 7, end: 14, text: "Second." },
        ],
        1,
        () => undefined,
      );
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    await fireEvent.click(screen.getByRole("button", { name: "Play narration" }));
    await vi.waitFor(() => expect(gateway.start).toHaveBeenCalledOnce());
    await fireEvent.click(screen.getByRole("button", { name: "Close audio player" }));
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.queryByRole("navigation", { name: "Narration" })).toBeNull();
    const reopen = screen.getByRole("button", { name: "Open audio player" });
    await vi.waitFor(() => expect(reopen).toHaveFocus());
    await fireEvent.click(reopen);
    expect(screen.getByRole("navigation", { name: "Narration" })).toBeInTheDocument();
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByText("Passage 2 of 2")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Play narration" })).toHaveFocus(),
    );
    n.dispose();
  });

  it("brings the player back when narration starts from the reader while closed", async () => {
    const gateway: NarrationGateway = {
      ...silentGateway(),
      providers: async () => [piper],
      start: vi.fn(async () => undefined),
    };
    let n!: NarrationController;
    render(() => {
      n = createNarration({ gateway });
      n.attachReader(
        { id: 7, title: "A quiet book", contentHash: "test" },
        [{ section: "one", start: 0, end: 6, text: "First." }],
        0,
        () => undefined,
      );
      return <NarrationBar narration={n} onVoices={() => undefined} />;
    });
    await n.loadProviders();
    await fireEvent.click(screen.getByRole("button", { name: "Close audio player" }));
    expect(screen.queryByRole("navigation", { name: "Narration" })).toBeNull();
    void n.readFromHere(0);
    expect(await screen.findByRole("navigation", { name: "Narration" })).toBeInTheDocument();
    expect(screen.getByText("Preparing audio…")).toBeInTheDocument();
    n.dispose();
  });
});
