import { createEffect, createSignal, createUniqueId, on, onCleanup, onMount, Show } from "solid-js";
import { Icon } from "../components/ui/Icon";
import { createPopoverDismissal } from "../components/ui/popover";
import { type NarrationController, providerForVoice } from "./narration";

/** Application-level controls stay available in the library and other readers. */
export function NarrationBar(props: { narration: NarrationController; onVoices(): void }) {
  const n = props.narration;
  const [closed, setClosed] = createSignal(false);
  /** Reopening from the corner button moves focus into the player. */
  const [focusPlay, setFocusPlay] = createSignal(false);
  let reopenButton: HTMLButtonElement | undefined;
  // Sound started elsewhere, such as "Read from here", needs its controls back.
  createEffect(
    on(
      () => n.status(),
      (status) => {
        if (["preparing", "buffering", "playing", "error"].includes(status)) setClosed(false);
      },
      { defer: true },
    ),
  );
  function close() {
    n.stop();
    setFocusPlay(false);
    setClosed(true);
    queueMicrotask(() => reopenButton?.focus());
  }
  function open() {
    setFocusPlay(true);
    setClosed(false);
  }
  return (
    <Show
      when={!closed()}
      fallback={
        <button
          type="button"
          class="icon-button narration-reopen"
          aria-label="Open audio player"
          title="Open audio player"
          ref={reopenButton}
          onClick={open}
        >
          <Icon name="headphones" size={22} />
        </button>
      }
    >
      <NarrationDock
        narration={n}
        onVoices={props.onVoices}
        onClose={close}
        focusPlay={focusPlay()}
      />
    </Show>
  );
}

/** The dock itself, mounted only while the audio player is open. */
function NarrationDock(props: {
  narration: NarrationController;
  onVoices(): void;
  onClose(): void;
  focusPlay: boolean;
}) {
  const n = props.narration;
  const available = () => providerForVoice(n.providers(), n.voice());
  const active = () => ["playing", "preparing", "buffering"].includes(n.status());
  const voiceName = () => available()?.voices.find((voice) => voice.id === n.voice())?.name;
  /** The open book has nothing to speak, such as a scanned PDF. */
  const silent = () => n.book() !== undefined && n.chunks().length === 0;
  const stateLabel = () => {
    if (silent()) return "No text to read aloud";
    return {
      idle: "Ready to listen",
      preparing: "Preparing audio…",
      buffering: "Buffering audio…",
      playing: "Playing",
      paused: "Paused",
      ended: "Finished",
      error: "Playback interrupted",
    }[n.status()];
  };
  const [dismissed, setDismissed] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [draftVolume, setDraftVolume] = createSignal<number>();
  const shownVolume = () => draftVolume() ?? Math.round(n.volume() * 100);
  let volumeBusy = false;
  let queuedVolume: number | undefined;
  async function sendVolume(value: number) {
    if (volumeBusy) {
      queuedVolume = value;
      return;
    }
    volumeBusy = true;
    try {
      await n.setVolume(value);
    } finally {
      volumeBusy = false;
      const next = queuedVolume;
      queuedVolume = undefined;
      if (next !== undefined) void sendVolume(next);
      else setDraftVolume(undefined);
    }
  }
  const settingsId = createUniqueId();
  let settings: HTMLDivElement | undefined;
  let settingsTrigger: HTMLButtonElement | undefined;
  createPopoverDismissal({
    open: settingsOpen,
    close: () => setSettingsOpen(false),
    root: () => settings,
    trigger: () => settingsTrigger,
  });
  let offer: HTMLDivElement | undefined;
  let playButton: HTMLButtonElement | undefined;
  createPopoverDismissal({
    open: n.pageOffer,
    close: n.dismissPageOffer,
    root: () => offer,
    trigger: () => playButton,
  });
  /** Runs a choice and keeps the keyboard on Play, since its button disappears. */
  const choose = (action: () => Promise<void>) => {
    void action();
    playButton?.focus();
  };
  let dock: HTMLElement | undefined;
  onMount(() => {
    const workspace = dock?.parentElement;
    const measure = () => {
      if (dock && workspace)
        workspace.style.setProperty(
          "--narration-height",
          `${dock.getBoundingClientRect().height}px`,
        );
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    if (dock) observer?.observe(dock);
    if (props.focusPlay) queueMicrotask(() => playButton?.focus());
    onCleanup(() => {
      observer?.disconnect();
      workspace?.style.removeProperty("--narration-height");
    });
  });
  createEffect(() => {
    n.error();
    setDismissed(false);
  });
  return (
    <nav class="narration-bar" aria-label="Narration" ref={dock}>
      <div class="narration-context">
        <strong title={n.book()?.title}>{n.book()?.title ?? "Choose a book"}</strong>
        <output aria-live="polite" class="narration-state">
          {n.providers().length === 0 ? "Narration unavailable in this build" : stateLabel()}
        </output>
      </div>
      <fieldset class="narration-controls" aria-label="Playback controls">
        <button
          type="button"
          class="icon-button"
          aria-label="Previous chunk"
          title="Previous chunk"
          disabled={!n.book() || n.index() <= 0}
          onClick={() => void n.step(-1)}
        >
          <Icon name="previous" />
        </button>
        <button
          type="button"
          class="play-button narration-play"
          aria-label={active() ? "Pause narration" : "Play narration"}
          title={active() ? "Pause narration" : "Play narration"}
          disabled={!n.book() || silent() || !available()}
          ref={playButton}
          onClick={() => void (active() ? n.pause() : n.requestPlay())}
        >
          <Icon name={active() ? "pause" : "play"} size={22} />
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label="Next chunk"
          title="Next chunk"
          disabled={!n.book() || n.index() >= n.chunks().length - 1}
          onClick={() => void n.step(1)}
        >
          <Icon name="next" />
        </button>
        <Show when={n.pageOffer()}>
          <div
            class="narration-offer"
            role="dialog"
            aria-label="Where should narration start?"
            ref={offer}
          >
            <button
              type="button"
              class="voice-primary"
              ref={(button) => queueMicrotask(() => button.focus())}
              onClick={() => choose(n.playFromPage)}
            >
              Play from this page
            </button>
            <button type="button" class="text-button" onClick={() => choose(n.play)}>
              {n.status() === "ended"
                ? "Start from the beginning"
                : `Continue from passage ${Math.max(0, n.index()) + 1}`}
            </button>
          </div>
        </Show>
      </fieldset>
      <div class="narration-settings">
        <div class="narration-options" ref={settings}>
          <button
            type="button"
            class="narration-settings-trigger"
            aria-label="Playback settings"
            title="Playback settings"
            aria-expanded={settingsOpen()}
            aria-controls={settingsId}
            ref={settingsTrigger}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            {n.rate().toFixed(2)}×
          </button>
          <Show when={settingsOpen()}>
            <section
              class="narration-settings-panel"
              id={settingsId}
              aria-label="Playback settings"
            >
              <strong>Playback settings</strong>
              <label class="narration-rate">
                Speed
                <input
                  aria-label="Speaking rate"
                  type="range"
                  min={available()?.rateMin ?? 0.75}
                  max={available()?.rateMax ?? 2.5}
                  step="0.05"
                  value={n.rate()}
                  disabled={!available()}
                  onChange={(e) => void n.setSpeakingRate(Number(e.currentTarget.value))}
                />
                <output>{n.rate().toFixed(2)}×</output>
              </label>
              <label class="narration-rate">
                Volume
                <input
                  aria-label="Volume"
                  type="range"
                  min="0"
                  max={n.volumeLimit() * 100}
                  step="5"
                  value={shownVolume()}
                  onInput={(e) => {
                    const percent = Number(e.currentTarget.value);
                    setDraftVolume(percent);
                    void sendVolume(percent / 100);
                  }}
                />
                <output>{shownVolume()}%</output>
              </label>
              <label class="check-field">
                <input
                  type="checkbox"
                  checked={n.enhancement() !== "off"}
                  onChange={(e) => void n.setEnhancement(e.currentTarget.checked ? "on" : "off")}
                />
                Enhance voice
              </label>
              <label
                class="check-field"
                title="Louder and clearer, for noisy places and dull voices"
              >
                <input
                  type="checkbox"
                  checked={n.enhancement() === "boost"}
                  onChange={(e) => void n.setEnhancement(e.currentTarget.checked ? "boost" : "on")}
                />
                Voice boost
              </label>
              <span class="narration-provider">{voiceName() ?? "No voice installed"}</span>
            </section>
          </Show>
        </div>
        <button type="button" class="narration-voices" onClick={props.onVoices}>
          <Icon name="headphones" size={18} />
          {available() ? "Voices" : "Install voice"}
        </button>
        <button
          type="button"
          class="icon-button narration-close"
          aria-label="Close audio player"
          title="Close audio player"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <Show when={n.book() && n.chunks().length > 0}>
        <div class="narration-progress">
          <progress
            aria-label="Reading progress"
            value={Math.max(0, n.index()) + 1}
            max={n.chunks().length}
          />
          <span>
            Passage {Math.max(0, n.index()) + 1} of {n.chunks().length}
          </span>
        </div>
      </Show>
      <Show when={n.error()}>
        {(message) => (
          <div class="narration-error">
            <p>{message()}</p>
            <button type="button" class="text-button" onClick={() => void n.retry()}>
              Retry
            </button>
            <button type="button" class="text-button" onClick={props.onVoices}>
              Voice settings
            </button>
          </div>
        )}
      </Show>
      <Show when={n.error() && !dismissed()}>
        <aside role="alert" class="audio-toast">
          {n.error()}
          <button
            type="button"
            class="text-button"
            aria-label="Dismiss notification"
            onClick={() => setDismissed(true)}
          >
            Dismiss
          </button>
        </aside>
      </Show>
    </nav>
  );
}
