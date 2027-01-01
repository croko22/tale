import { listen } from "@tauri-apps/api/event";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { commands } from "../bindings";
import { Icon } from "../components/ui/Icon";
import { errorMessage } from "../library";
import { orderSpeakers, orderVoices } from "./voice-order";

export type VoiceOffer = {
  /** Id of the speech engine this offer installs a voice for. */
  provider?: string;
  id: string;
  name: string;
  language: string;
  download_size: number;
  installed: boolean;
  license: string;
  license_url: string;
  /** Voices inside a multi-speaker bundle; empty when the offer is one voice. */
  speakers?: { id: string; name: string; language: string }[];
};
export type SpeechEngine = {
  id: string;
  name: string;
  available: boolean;
  reason?: string | null;
};
export type VoiceProgress = { voice_id: string; phase: string; received: number; total: number };
export type VoiceSetupGateway = {
  catalog(): Promise<VoiceOffer[]>;
  /** Speech engines with the reason a disabled one cannot be used. */
  providers?(): Promise<SpeechEngine[]>;
  /** Voice ids starred as favorites. */
  favorites?(): Promise<string[]>;
  /** Saves one favorite toggle and returns the updated list. */
  setFavorite?(id: string, favorite: boolean): Promise<string[]>;
  listen(receive: (progress: VoiceProgress) => void): Promise<() => void>;
  install(id: string): Promise<unknown>;
  cancel(): Promise<unknown>;
};

async function unwrap<T>(
  result: Promise<{ status: "ok"; data: T } | { status: "error"; error: unknown }>,
): Promise<T> {
  const value = await result;
  if (value.status === "error") throw value.error;
  return value.data;
}

const gateway: VoiceSetupGateway = {
  catalog: () => unwrap(commands.voiceCatalog()),
  providers: () => unwrap(commands.narrationProviders()),
  favorites: () => unwrap(commands.favoriteVoices()),
  setFavorite: (id, favorite) => unwrap(commands.setFavoriteVoice(id, favorite)),
  listen: (receive) =>
    listen<VoiceProgress>("voice-installation", ({ payload }) => receive(payload)),
  install: (id) => unwrap(commands.installVoice(id)),
  cancel: () => commands.cancelVoiceInstall(),
};

/** Voice assets are installed and verified by Rust; the user never needs a terminal. */
export function VoiceSetup(props: {
  onClose(): void;
  onInstalled(): void | Promise<void>;
  active?: string;
  onUse?(id: string): void | Promise<void>;
  gateway?: VoiceSetupGateway;
}) {
  const io = props.gateway ?? gateway;
  const [voices, setVoices] = createSignal<VoiceOffer[]>([]);
  const [favorites, setFavorites] = createSignal<string[]>([]);
  const [engines, setEngines] = createSignal<SpeechEngine[]>([]);
  const [listed, setListed] = createSignal(false);
  const orderedVoices = createMemo(() => orderVoices(voices(), props.active, favorites()));
  // An engine with installable voices already says what to do in its own offers.
  const disabledEngines = () =>
    listed()
      ? engines().filter(
          (engine) =>
            !engine.available &&
            engine.reason &&
            !voices().some((voice) => voice.provider === engine.id),
        )
      : [];
  const [busy, setBusy] = createSignal(false);
  const [progress, setProgress] = createSignal<VoiceProgress>();
  const [error, setError] = createSignal("");
  let dialog: HTMLDialogElement | undefined;
  let opener: HTMLElement | undefined;
  let disposed = false;
  let cancelRequested = false;
  let unlisten: (() => void) | undefined;
  let favoriteQueue: Promise<void> = Promise.resolve();
  let pendingFavoriteSaves = 0;
  let favoritesToggled = false;
  const favoriteVersions = new Map<string, number>();
  const ready = io
    .listen((event) => {
      if (!disposed) setProgress(event);
    })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
  void ready.catch((cause) =>
    setError(errorMessage(cause, "Voice installation progress is unavailable.")),
  );
  async function loadEngines() {
    try {
      const list = (await io.providers?.()) ?? [];
      if (!disposed) setEngines(list);
    } catch (cause) {
      if (!disposed) setError(errorMessage(cause, "Speech engines could not be listed."));
    }
  }
  async function loadFavorites() {
    if (!io.favorites) return;
    try {
      const list = await io.favorites();
      if (!disposed && !favoritesToggled) setFavorites(list);
    } catch (cause) {
      if (!disposed && !favoritesToggled) {
        setError(errorMessage(cause, "Favorite voices could not be loaded."));
      }
    }
  }
  onMount(() => {
    void loadEngines();
    void loadFavorites();
    if (document.activeElement instanceof HTMLElement) opener = document.activeElement;
    if (typeof dialog?.showModal === "function") dialog.showModal();
    else dialog?.setAttribute("open", "");
    dialog?.querySelector<HTMLButtonElement>(".audio-dialog-close")?.focus();
    void io
      .catalog()
      .then((list) => {
        if (disposed) return;
        setVoices(list);
        setListed(true);
      })
      .catch((cause) => setError(errorMessage(cause, "Voices could not be listed.")));
  });
  onCleanup(() => {
    disposed = true;
    unlisten?.();
    if (typeof dialog?.close === "function") dialog.close();
    if (opener?.isConnected) opener.focus();
  });

  function choicesFor(voice: VoiceOffer) {
    const choices = voice.speakers?.length ? voice.speakers : [voice];
    return orderSpeakers(choices, props.active, favorites());
  }

  /** Reordering moves the offers in the page, which drops focus from inside them. */
  function updateFavorites(next: string[]) {
    const focused = document.activeElement;
    setFavorites(next);
    if (focused instanceof HTMLElement && focused.isConnected && document.activeElement !== focused)
      focused.focus();
  }

  function toggleFavorite(id: string) {
    favoritesToggled = true;
    const current = favorites();
    const favorite = !current.includes(id);
    const next = favorite ? [...current, id] : current.filter((entry) => entry !== id);
    const version = (favoriteVersions.get(id) ?? 0) + 1;
    favoriteVersions.set(id, version);
    updateFavorites(next);
    setError("");
    if (!io.setFavorite) return;
    const save = io.setFavorite;
    pendingFavoriteSaves += 1;
    favoriteQueue = favoriteQueue
      .then(async () => {
        try {
          const saved = await save(id, favorite);
          if (disposed) return;
          pendingFavoriteSaves -= 1;
          if (pendingFavoriteSaves === 0) updateFavorites(saved);
        } catch (cause) {
          if (disposed) return;
          pendingFavoriteSaves -= 1;
          if (favoriteVersions.get(id) === version) {
            const latest = favorites();
            const reverted = favorite
              ? latest.filter((entry) => entry !== id)
              : latest.includes(id)
                ? latest
                : [...latest, id];
            updateFavorites(reverted);
          }
          setError(errorMessage(cause, "The favorite could not be saved."));
        }
      })
      .catch(() => undefined);
  }

  function FavoriteStar(props: { id: string; name: string }) {
    const favorite = () => favorites().includes(props.id);
    const label = () =>
      favorite() ? `Remove ${props.name} from favorites` : `Add ${props.name} to favorites`;
    return (
      <button
        type="button"
        class="voice-favorite"
        aria-label={label()}
        aria-pressed={favorite()}
        title={label()}
        onClick={() => toggleFavorite(props.id)}
      >
        <Icon name="star" size={17} filled={favorite()} />
      </button>
    );
  }

  async function install(id: string) {
    cancelRequested = false;
    setBusy(true);
    setError("");
    setProgress({ voice_id: id, phase: "downloading", received: 0, total: 0 });
    try {
      await ready;
      await io.install(id);
      if (disposed) return;
      setVoices(await io.catalog());
      await loadEngines();
      await props.onInstalled();
    } catch (cause) {
      if (!disposed)
        setError(
          cancelRequested
            ? "Installation cancelled. You can retry whenever you are ready."
            : errorMessage(
                cause,
                "The voice could not be installed. Check your connection and retry.",
              ),
        );
    } finally {
      if (!disposed) setBusy(false);
    }
  }

  return (
    <dialog
      class="audio-dialog"
      aria-modal="true"
      aria-labelledby="voice-setup-title"
      aria-describedby="voice-setup-intro"
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy()) props.onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy()) props.onClose();
        }
        if (event.key === "Tab" && dialog) {
          const controls = Array.from(
            dialog.querySelectorAll<HTMLElement>(
              "button:not(:disabled), summary, input:not(:disabled), a[href]",
            ),
          ).filter(
            (element) => !element.closest("details:not([open])") || element.matches("summary"),
          );
          const first = controls[0];
          const last = controls[controls.length - 1];
          const focused = document.activeElement;
          if (!first) {
            event.preventDefault();
            dialog.focus();
          } else if (event.shiftKey && (focused === first || focused === dialog)) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && (focused === last || focused === dialog)) {
            event.preventDefault();
            first.focus();
          }
        }
      }}
    >
      <header class="audio-dialog-header">
        <div>
          <h2 id="voice-setup-title">Listening voices</h2>
          <p id="voice-setup-intro">
            Install a voice once. Your books are spoken on this device, offline, and the active
            voice narrates every book.
          </p>
        </div>
        <button
          type="button"
          class="icon-button audio-dialog-close"
          aria-label="Close voice settings"
          title="Close"
          disabled={busy()}
          aria-describedby={busy() ? "voice-install-close-help" : undefined}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <div class="voice-list">
        <For each={orderedVoices()}>
          {(voice) => (
            <article class="voice-offer">
              <div class="voice-offer-head">
                <h3>
                  {voice.name}
                  <Show
                    when={
                      props.active === voice.id ||
                      voice.speakers?.some((speaker) => speaker.id === props.active)
                    }
                  >
                    <span class="voice-active">Active</span>
                  </Show>
                </h3>
                <span class="voice-offer-size">
                  {Math.ceil(voice.download_size / 1_000_000)} MB
                </span>
              </div>
              <p class="voice-offer-meta">{voice.language}</p>
              <Show
                when={voice.installed}
                fallback={<p class="voice-offer-state">Not installed</p>}
              >
                <p class="voice-offer-state">Installed — works offline</p>
              </Show>
              <details class="voice-offer-license">
                <summary>License</summary>
                <p>{voice.license}</p>
                <p class="voice-license-source">{voice.license_url}</p>
              </details>
              <div class="voice-actions">
                <Show
                  when={voice.installed}
                  fallback={
                    <>
                      <button
                        type="button"
                        class="voice-primary"
                        disabled={busy()}
                        aria-label={`Install ${voice.name}`}
                        onClick={() => void install(voice.id)}
                      >
                        Install voice
                      </button>
                      <Show
                        when={(voice.speakers?.length ?? 0) > 0}
                        fallback={<FavoriteStar id={voice.id} name={voice.name} />}
                      >
                        <For each={choicesFor(voice)}>
                          {(choice) => (
                            <div class="voice-choice">
                              <span class="voice-choice-name">{choice.name}</span>
                              <span class="voice-choice-language">{choice.language}</span>
                              <FavoriteStar id={choice.id} name={choice.name} />
                            </div>
                          )}
                        </For>
                      </Show>
                    </>
                  }
                >
                  <For each={choicesFor(voice)}>
                    {(choice) => (
                      <div class="voice-choice">
                        <button
                          type="button"
                          class="voice-primary"
                          disabled={busy() || props.active === choice.id}
                          aria-label={`Use ${choice.name}`}
                          onClick={() => void props.onUse?.(choice.id)}
                        >
                          {props.active === choice.id
                            ? choice.id === voice.id
                              ? "In use"
                              : `${choice.name} (${choice.language}) in use`
                            : choice.id === voice.id
                              ? "Use voice"
                              : `Use ${choice.name} (${choice.language})`}
                        </button>
                        <FavoriteStar id={choice.id} name={choice.name} />
                      </div>
                    )}
                  </For>
                  <details class="voice-repair">
                    <summary>Repair voice</summary>
                    <p>Download and verify this voice again if speech is not working.</p>
                    <button
                      type="button"
                      class="text-button"
                      disabled={busy()}
                      aria-label={`Repair ${voice.name}`}
                      onClick={() => void install(voice.id)}
                    >
                      Reinstall voice
                    </button>
                  </details>
                </Show>
              </div>
              <Show when={busy() && progress()?.voice_id === voice.id}>
                <p role="status">{progress()?.phase ?? "Preparing installation"}…</p>
                <progress
                  aria-label={`${voice.name} installation`}
                  value={progress()?.received ?? 0}
                  max={Math.max(1, progress()?.total ?? 1)}
                />
              </Show>
            </article>
          )}
        </For>
        <For each={disabledEngines()}>
          {(engine) => (
            <article class="voice-offer" aria-label={engine.name}>
              <div class="voice-offer-head">
                <h3>{engine.name}</h3>
              </div>
              <p class="voice-offer-state">Unavailable</p>
              <p class="voice-offer-meta">{engine.reason}</p>
            </article>
          )}
        </For>
      </div>
      <Show when={busy()}>
        <footer class="audio-dialog-footer">
          <p id="voice-install-close-help">Cancel the installation before closing this window.</p>
          <button
            type="button"
            class="text-button"
            onClick={() => {
              cancelRequested = true;
              void io
                .cancel()
                .catch((cause) =>
                  setError(errorMessage(cause, "Cancellation could not be requested.")),
                );
            }}
          >
            Cancel installation
          </button>
        </footer>
      </Show>
      <Show when={error()}>
        <p class="audio-dialog-error" role="alert">
          {error()}
        </p>
      </Show>
    </dialog>
  );
}
