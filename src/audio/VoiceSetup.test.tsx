import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal, Show } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { type VoiceOffer, VoiceSetup, type VoiceSetupGateway } from "./VoiceSetup";

describe("in-app voice installation", () => {
  it("installs a catalog voice with progress and refreshes its offline availability", async () => {
    let installed = false;
    const onInstalled = vi.fn();
    const gateway: VoiceSetupGateway = {
      catalog: async () => [
        {
          id: "english",
          name: "English",
          language: "en-US",
          download_size: 1024,
          installed,
          license: "Test license",
          license_url: "https://example.invalid/license",
        },
      ],
      listen: async () => () => undefined,
      install: vi.fn(async () => {
        installed = true;
      }),
      cancel: vi.fn(async () => undefined),
    };
    render(() => (
      <VoiceSetup gateway={gateway} onClose={() => undefined} onInstalled={onInstalled} />
    ));
    await fireEvent.click(await screen.findByRole("button", { name: "Install English" }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledOnce());
    expect(gateway.install).toHaveBeenCalledWith("english");
    expect(await screen.findByText("Installed — works offline")).toBeInTheDocument();
    expect(screen.queryByText(/cargo|bun run|copy.*model/i)).toBeNull();
  });
});

describe("voice selection", () => {
  it("marks the active voice and hands another installed voice to the caller", async () => {
    const onUse = vi.fn();
    const gateway: VoiceSetupGateway = {
      catalog: async () => [
        {
          id: "english",
          name: "English",
          language: "en-US",
          download_size: 1024,
          installed: true,
          license: "Test license",
          license_url: "https://example.invalid/license",
        },
        {
          id: "spanish",
          name: "Spanish",
          language: "es-MX",
          download_size: 2048,
          installed: true,
          license: "Test license",
          license_url: "https://example.invalid/license",
        },
      ],
      listen: async () => () => undefined,
      install: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
    };
    render(() => (
      <VoiceSetup
        gateway={gateway}
        onClose={() => undefined}
        onInstalled={() => undefined}
        active="spanish"
        onUse={onUse}
      />
    ));
    expect(await screen.findByText("Active")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use Spanish" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use English" })).toHaveClass("voice-primary");
    expect(screen.getAllByText("Repair voice", { selector: "summary" })).toHaveLength(2);
    await fireEvent.click(screen.getByRole("button", { name: "Use English" }));
    expect(onUse).toHaveBeenCalledWith("english");
  });
});

describe("speech engines", () => {
  const offer = {
    name: "English",
    language: "en-US",
    download_size: 1024,
    installed: true,
    license: "Test license",
    license_url: "https://example.invalid/license",
    speakers: [],
  };
  const io = (overrides: Partial<VoiceSetupGateway>): VoiceSetupGateway => ({
    catalog: async () => [{ ...offer, id: "english" }],
    listen: async () => () => undefined,
    install: vi.fn(async () => undefined),
    cancel: async () => undefined,
    ...overrides,
  });

  it("shows a disabled engine with its reason and offers no action for it", async () => {
    render(() => (
      <VoiceSetup
        gateway={io({
          providers: async () => [
            { id: "piper", name: "Piper (local)", available: true, reason: null },
            {
              id: "kokoro",
              name: "Kokoro (local)",
              available: false,
              reason: "No verified model.",
            },
          ],
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const engine = await screen.findByRole("article", { name: "Kokoro (local)" });
    expect(engine).toHaveTextContent("Unavailable");
    expect(engine).toHaveTextContent("No verified model.");
    expect(within(engine).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("article", { name: "Piper (local)" })).toBeNull();
    expect(screen.getByRole("button", { name: "Use English" })).toBeEnabled();
  });

  it("does not report an engine as broken while its voices can still be installed", async () => {
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [{ ...offer, id: "english", provider: "piper", installed: false }],
          providers: async () => [
            { id: "piper", name: "Piper (local)", available: false, reason: "Voice is damaged." },
            { id: "kokoro", name: "Kokoro (local)", available: false, reason: "No model." },
          ],
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    expect(await screen.findByRole("button", { name: "Install English" })).toBeEnabled();
    expect(await screen.findByRole("article", { name: "Kokoro (local)" })).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Piper (local)" })).toBeNull();
    expect(screen.queryByText("Voice is damaged.")).toBeNull();
  });

  it("clears the reason once an installation makes the engine available", async () => {
    let available = false;
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [{ ...offer, id: "kokoro", name: "Kokoro", installed: available }],
          providers: async () => [
            {
              id: "kokoro",
              name: "Kokoro (local)",
              available,
              reason: available ? null : "Missing.",
            },
          ],
          install: async () => {
            available = true;
          },
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    expect(await screen.findByText("Missing.")).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole("button", { name: "Install Kokoro" }));
    await waitFor(() => expect(screen.queryByText("Missing.")).toBeNull());
  });

  it("selects one speaker of an installed bundle, never the bundle itself", async () => {
    const onUse = vi.fn();
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [
            {
              ...offer,
              id: "kokoro",
              name: "Kokoro",
              speakers: [
                { id: "kokoro:one", name: "One", language: "en-US" },
                { id: "kokoro:two", name: "Two", language: "en-GB" },
              ],
            },
          ],
        })}
        active="kokoro:one"
        onClose={() => undefined}
        onInstalled={() => undefined}
        onUse={onUse}
      />
    ));
    const active = await screen.findByRole("button", { name: "Use One" });
    expect(active).toBeDisabled();
    expect(active).toHaveTextContent("One (en-US) in use");
    expect(screen.queryByRole("button", { name: "Use Kokoro" })).toBeNull();
    expect(screen.getByText("Active")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Use Two" }));
    expect(onUse).toHaveBeenCalledWith("kokoro:two");
  });
});

describe("voice dialog chrome", () => {
  const gateway = (): VoiceSetupGateway => ({
    catalog: async () => [],
    listen: async () => () => undefined,
    install: async () => undefined,
    cancel: async () => undefined,
  });

  it("closes from a header icon instead of a footer text button", async () => {
    const onClose = vi.fn();
    render(() => (
      <VoiceSetup gateway={gateway()} onClose={onClose} onInstalled={() => undefined} />
    ));
    expect(await screen.findByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    const control = screen.getByRole("button", { name: "Close voice settings" });
    expect(control.textContent?.trim()).toBe("");
    expect(control.getAttribute("title")).toBe("Close");
    await fireEvent.click(control);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("dismisses on Escape", async () => {
    const onClose = vi.fn();
    render(() => (
      <VoiceSetup gateway={gateway()} onClose={onClose} onInstalled={() => undefined} />
    ));
    await fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("contains keyboard focus and restores it to the opener after dismissal", async () => {
    const user = userEvent.setup();
    render(() => {
      const [open, setOpen] = createSignal(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Voices
          </button>
          <Show when={open()}>
            <VoiceSetup
              gateway={gateway()}
              onClose={() => setOpen(false)}
              onInstalled={() => undefined}
            />
          </Show>
          <button type="button">Outside</button>
        </>
      );
    });
    const opener = screen.getByRole("button", { name: "Voices" });
    await user.click(opener);
    const close = screen.getByRole("button", { name: "Close voice settings" });
    close.focus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("keeps the dialog open during installation and explains how to close it", async () => {
    let finish: () => void = () => undefined;
    const io: VoiceSetupGateway = {
      ...gateway(),
      catalog: async () => [
        {
          id: "english",
          name: "English",
          language: "en-US",
          download_size: 1000,
          installed: false,
          license: "Test",
          license_url: "https://example.invalid",
        },
      ],
      install: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      cancel: vi.fn(async () => finish()),
    };
    const onClose = vi.fn();
    render(() => <VoiceSetup gateway={io} onClose={onClose} onInstalled={() => undefined} />);
    await fireEvent.click(await screen.findByRole("button", { name: "Install English" }));
    expect(screen.getByRole("button", { name: "Close voice settings" })).toBeDisabled();
    expect(
      screen.getByText("Cancel the installation before closing this window."),
    ).toBeInTheDocument();
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel installation" }));
    expect(io.cancel).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close voice settings" })).toBeEnabled(),
    );
  });
});

describe("favorite voices", () => {
  const offer = (id: string, name: string, extra: Partial<VoiceOffer> = {}): VoiceOffer => ({
    id,
    name,
    language: "en-US",
    download_size: 1024,
    installed: true,
    license: "Test license",
    license_url: "https://example.invalid/license",
    speakers: [],
    ...extra,
  });
  const io = (overrides: Partial<VoiceSetupGateway>): VoiceSetupGateway => ({
    catalog: async () => [offer("english", "English"), offer("spanish", "Spanish")],
    favorites: async () => [],
    setFavorite: vi.fn(async (id: string, favorite: boolean) => (favorite ? [id] : [])),
    listen: async () => () => undefined,
    install: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    ...overrides,
  });
  const offerNames = () =>
    screen
      .getAllByRole("article")
      .map((article) => article.querySelector("h3")?.textContent?.replace("Active", "").trim());
  const pendingSaves = () => {
    const saves: { resolve: (value: string[]) => void; reject: (reason?: unknown) => void }[] = [];
    const setFavorite = vi.fn(
      () =>
        new Promise<string[]>((resolve, reject) => {
          saves.push({ resolve, reject });
        }),
    );
    return { saves, setFavorite };
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("orders the active voice, favorites, then the rest in catalog order", async () => {
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [
            offer("english", "English"),
            offer("spanish", "Spanish"),
            offer("german", "German"),
            offer("french", "French"),
          ],
          favorites: async () => ["german"],
        })}
        active="spanish"
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    await waitFor(() => expect(offerNames()).toEqual(["Spanish", "German", "English", "French"]));
    expect(screen.getByRole("button", { name: "Remove German from favorites" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("orders a bundle's speakers active first, then favorites, then the rest", async () => {
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [
            offer("bundle", "Bundle", {
              speakers: [
                { id: "bundle:one", name: "One", language: "en-US" },
                { id: "bundle:two", name: "Two", language: "en-GB" },
                { id: "bundle:three", name: "Three", language: "en-AU" },
              ],
            }),
          ],
          favorites: async () => ["bundle:one"],
        })}
        active="bundle:three"
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    await screen.findByRole("button", { name: "Remove One from favorites" });
    expect(
      screen
        .getAllByRole("button", { name: /^Use / })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Use Three", "Use One", "Use Two"]);
  });

  it("changes the star immediately for a voice that is not installed and sends the toggle", async () => {
    let finish: (value: string[]) => void = () => undefined;
    const setFavorite = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
        }),
    );
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [offer("english", "English", { installed: false })],
          setFavorite,
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Add English to favorites" });
    expect(star).toHaveAttribute("aria-pressed", "false");
    await fireEvent.click(star);
    expect(star).toHaveAttribute("aria-pressed", "true");
    expect(star).toHaveAccessibleName("Remove English from favorites");
    expect(setFavorite).toHaveBeenCalledWith("english", true);
    finish(["english"]);
    await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "true"));
  });

  it("removes a favorite and sends false", async () => {
    const setFavorite = vi.fn(async (id: string, favorite: boolean) => (favorite ? [id] : []));
    render(() => (
      <VoiceSetup
        gateway={io({ favorites: async () => ["spanish"], setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Remove Spanish from favorites" });
    await fireEvent.click(star);
    expect(setFavorite).toHaveBeenCalledWith("spanish", false);
    expect(star).toHaveAccessibleName("Add Spanish to favorites");
  });

  it("puts the star back and shows the error when saving fails", async () => {
    const setFavorite = vi.fn(async () => {
      throw { kind: "database", message: "Favorites could not be saved." };
    });
    render(() => (
      <VoiceSetup
        gateway={io({ setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Add English to favorites" });
    await fireEvent.click(star);
    expect(await screen.findByRole("alert")).toHaveTextContent("Favorites could not be saved.");
    expect(star).toHaveAttribute("aria-pressed", "false");
    expect(star).toHaveAccessibleName("Add English to favorites");
  });

  it("keeps focus on the pressed star after the list reorders", async () => {
    const user = userEvent.setup();
    render(() => (
      <VoiceSetup
        gateway={io({ setFavorite: vi.fn(async (id: string) => [id]) })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Add Spanish to favorites" });
    await user.click(star);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove Spanish from favorites" })).toHaveFocus(),
    );
    expect(offerNames()).toEqual(["Spanish", "English"]);
  });

  it.each(["English", "Spanish"])(
    "keeps focus inside the %s voice when a failed save moves it",
    async (name) => {
      const { saves, setFavorite } = pendingSaves();
      render(() => (
        <VoiceSetup
          gateway={io({ setFavorite })}
          onClose={() => undefined}
          onInstalled={() => undefined}
        />
      ));
      fireEvent.click(await screen.findByRole("button", { name: "Add Spanish to favorites" }));
      expect(offerNames()).toEqual(["Spanish", "English"]);
      await waitFor(() => expect(saves).toHaveLength(1));
      const offer = screen.getByRole("heading", { name }).closest("article") as HTMLElement;
      const license = within(offer).getByText("License");
      license.tabIndex = 0;
      license.focus();
      saves[0].reject({ kind: "database", message: "Not saved." });
      await screen.findByRole("alert");
      expect(offerNames()).toEqual(["English", "Spanish"]);
      expect(license).toHaveFocus();
    },
  );

  it("queues saves in click order and keeps both stars pressed while a save waits", async () => {
    const { saves, setFavorite } = pendingSaves();
    render(() => (
      <VoiceSetup
        gateway={io({ setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const english = await screen.findByRole("button", { name: "Add English to favorites" });
    const spanish = await screen.findByRole("button", { name: "Add Spanish to favorites" });
    await fireEvent.click(english);
    await fireEvent.click(spanish);
    expect(setFavorite).toHaveBeenCalledTimes(1);
    expect(setFavorite).toHaveBeenLastCalledWith("english", true);
    expect(english).toHaveAttribute("aria-pressed", "true");
    expect(spanish).toHaveAttribute("aria-pressed", "true");
    saves[0]?.resolve(["english"]);
    await waitFor(() => expect(setFavorite).toHaveBeenCalledTimes(2));
    expect(setFavorite).toHaveBeenLastCalledWith("spanish", true);
    expect(english).toHaveAttribute("aria-pressed", "true");
    expect(spanish).toHaveAttribute("aria-pressed", "true");
    saves[1]?.resolve(["english", "spanish"]);
    await flush();
    expect(english).toHaveAttribute("aria-pressed", "true");
    expect(spanish).toHaveAttribute("aria-pressed", "true");
  });

  it("queues rapid clicks on the same star in order", async () => {
    const { saves, setFavorite } = pendingSaves();
    render(() => (
      <VoiceSetup
        gateway={io({ catalog: async () => [offer("english", "English")], setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Add English to favorites" });
    await fireEvent.click(star);
    await fireEvent.click(star);
    expect(setFavorite).toHaveBeenCalledTimes(1);
    expect(setFavorite).toHaveBeenLastCalledWith("english", true);
    expect(star).toHaveAttribute("aria-pressed", "false");
    saves[0]?.resolve(["english"]);
    await waitFor(() => expect(setFavorite).toHaveBeenCalledTimes(2));
    expect(setFavorite).toHaveBeenLastCalledWith("english", false);
    expect(star).toHaveAttribute("aria-pressed", "false");
    saves[1]?.resolve([]);
    await flush();
    expect(star).toHaveAttribute("aria-pressed", "false");
  });

  it("reverts only the voice whose save failed while another stays starred", async () => {
    const { saves, setFavorite } = pendingSaves();
    render(() => (
      <VoiceSetup
        gateway={io({ setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const english = await screen.findByRole("button", { name: "Add English to favorites" });
    const spanish = await screen.findByRole("button", { name: "Add Spanish to favorites" });
    await fireEvent.click(english);
    await fireEvent.click(spanish);
    saves[0]?.reject({ kind: "database", message: "Favorites could not be saved." });
    expect(await screen.findByRole("alert")).toHaveTextContent("Favorites could not be saved.");
    expect(english).toHaveAttribute("aria-pressed", "false");
    expect(spanish).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(setFavorite).toHaveBeenCalledTimes(2));
    expect(setFavorite).toHaveBeenLastCalledWith("spanish", true);
    saves[1]?.resolve(["spanish"]);
    await flush();
    expect(english).toHaveAttribute("aria-pressed", "false");
    expect(spanish).toHaveAttribute("aria-pressed", "true");
  });

  it("leaves focus where the user moved it when a save answers", async () => {
    const user = userEvent.setup();
    const { saves, setFavorite } = pendingSaves();
    render(() => (
      <VoiceSetup
        gateway={io({ catalog: async () => [offer("english", "English")], setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const star = await screen.findByRole("button", { name: "Add English to favorites" });
    await user.click(star);
    const close = screen.getByRole("button", { name: "Close voice settings" });
    close.focus();
    expect(close).toHaveFocus();
    saves[0]?.resolve([]);
    await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "false"));
    await flush();
    expect(close).toHaveFocus();
  });

  it("shows speaker names and languages next to stars for an uninstalled bundle", async () => {
    render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [
            offer("bundle", "Bundle", {
              installed: false,
              speakers: [
                { id: "bundle:one", name: "One", language: "en-US" },
                { id: "bundle:two", name: "Two", language: "en-GB" },
              ],
            }),
          ],
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const oneRow = (await screen.findByText("One")).closest(".voice-choice");
    expect(oneRow).toHaveTextContent("One");
    expect(oneRow).toHaveTextContent("en-US");
    const twoRow = screen.getByText("Two").closest(".voice-choice");
    expect(twoRow).toHaveTextContent("Two");
    expect(twoRow).toHaveTextContent("en-GB");
    expect(screen.getByRole("button", { name: "Install Bundle" })).toBeInTheDocument();
  });

  it("keeps a single uninstalled voice to Install plus its star", async () => {
    const { container } = render(() => (
      <VoiceSetup
        gateway={io({
          catalog: async () => [offer("english", "English", { installed: false })],
        })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    expect(await screen.findByRole("button", { name: "Install English" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add English to favorites" })).toBeInTheDocument();
    expect(container.querySelectorAll(".voice-choice")).toHaveLength(0);
  });

  it("ignores a favorites list that loads after the user toggled a star", async () => {
    let finishLoad: (value: string[]) => void = () => undefined;
    const load = new Promise<string[]>((resolve) => {
      finishLoad = resolve;
    });
    const setFavorite = vi.fn(async (id: string) => [id]);
    render(() => (
      <VoiceSetup
        gateway={io({ favorites: () => load, setFavorite })}
        onClose={() => undefined}
        onInstalled={() => undefined}
      />
    ));
    const english = await screen.findByRole("button", { name: "Add English to favorites" });
    await fireEvent.click(english);
    finishLoad(["spanish"]);
    await flush();
    expect(english).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Add Spanish to favorites" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});
