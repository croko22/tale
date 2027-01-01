import { fireEvent, render, screen } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ViewControls } from "../components/ui/ViewControls";
import { type Appearance, createAppearance, forwardShortcut } from "./createAppearance";

const native = vi.hoisted(() => ({
  setFullscreen: vi.fn(async (_on: boolean) => undefined),
  isFullscreen: vi.fn(async () => false),
  resized: undefined as (() => void) | undefined,
  scaled: undefined as ((event: { payload: number }) => void) | undefined,
  setAppearance: vi.fn(async (_look: unknown): Promise<unknown> => ({ status: "ok", data: null })),
  appearance: vi.fn(async () => ({
    status: "ok",
    data: { theme: "sepia", scale: 120, readerFont: 22, originalPages: true },
  })),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setFullscreen: native.setFullscreen,
    isFullscreen: native.isFullscreen,
    onResized: async (handler: () => void) => {
      native.resized = handler;
      return () => undefined;
    },
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, handler: (event: { payload: number }) => void) => {
    native.scaled = handler;
    return () => undefined;
  },
}));
vi.mock("../bindings", () => ({
  commands: {
    appearance: native.appearance,
    setAppearance: native.setAppearance,
    interfaceScale: async () => 135,
  },
}));

async function mount(onError?: (message: string) => void): Promise<Appearance> {
  let look: Appearance | undefined;
  render(() => {
    look = createAppearance({ desktop: true, onError });
    return <ViewControls appearance={look} text={{ disabled: false }} />;
  });
  if (!look) throw new Error("not mounted");
  const mounted = look;
  await vi.waitFor(() => expect(mounted.scale()).toBe(135));
  return mounted;
}
const press = (key: string, options: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.body, { key, ...options });

describe("appearance on the desktop", () => {
  beforeEach(() => vi.clearAllMocks());

  it("starts dark and shows what was saved", async () => {
    const look = await mount();
    expect(look.theme()).toBe("dark");
    await look.load();
    expect([look.theme(), look.chosenScale(), look.readerFont(), look.originalPages()]).toEqual([
      "sepia",
      120,
      22,
      true,
    ]);
    expect(native.setAppearance).not.toHaveBeenCalled();
  });

  it("saves a theme at once and a text-size drag once it settles", async () => {
    const look = await mount();
    look.setTheme("light");
    await vi.waitFor(() => expect(native.setAppearance).toHaveBeenCalledTimes(1));
    for (const size of [19, 20, 21]) look.setReaderFont(size);
    await vi.waitFor(() => expect(native.setAppearance).toHaveBeenCalledTimes(2));
    expect(native.setAppearance).toHaveBeenLastCalledWith({
      theme: "light",
      scale: null,
      readerFont: 21,
      originalPages: false,
    });
  });

  it("says when a choice could not be saved, and keeps showing it", async () => {
    const onError = vi.fn();
    const look = await mount(onError);
    native.setAppearance.mockResolvedValueOnce({
      status: "error",
      error: { kind: "database", message: "disk full" },
    });
    look.setTheme("light");
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(look.theme()).toBe("light");
  });

  it("steps the interface size from the monitor's and returns to it", async () => {
    const look = await mount();
    press("+", { ctrlKey: true });
    expect(look.chosenScale()).toBe(150);
    native.scaled?.({ payload: 150 });
    press("-", { ctrlKey: true });
    expect(look.chosenScale()).toBe(140);
    press("0", { ctrlKey: true });
    expect(look.chosenScale()).toBeNull();
    press("+");
    expect(look.chosenScale()).toBeNull();
    look.setScale(9000);
    expect(look.chosenScale()).toBe(250);
  });

  it("enters full screen with F11 or the button and leaves with Escape", async () => {
    const look = await mount();
    press("Escape");
    expect(native.setFullscreen).not.toHaveBeenCalled();
    press("F11");
    await vi.waitFor(() => expect(look.fullscreen()).toBe(true));
    press("Escape");
    await vi.waitFor(() => expect(look.fullscreen()).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    await screen.findByRole("button", { name: "Leave full screen" });
    // The desktop ended full screen on its own.
    native.resized?.();
    await screen.findByRole("button", { name: "Full screen" });
  });

  it("closes an open menu or dialog before it leaves full screen", async () => {
    const look = await mount();
    press("F11");
    await vi.waitFor(() => expect(look.fullscreen()).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    press("Escape");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(look.fullscreen()).toBe(true);

    const dialog = document.body.appendChild(document.createElement("dialog"));
    dialog.setAttribute("open", "");
    press("Escape");
    dialog.remove();
    expect(native.setFullscreen).toHaveBeenCalledTimes(1);
  });

  it("answers shortcuts pressed inside a book frame, and no other key", async () => {
    const look = await mount();
    const inFrame = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, cancelable: true });
      forwardShortcut(event);
      return event.defaultPrevented;
    };
    const seen = vi.fn();
    document.body.addEventListener("keydown", seen);
    expect(inFrame("ArrowRight")).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    expect(inFrame("F11")).toBe(true);
    document.body.removeEventListener("keydown", seen);
    await vi.waitFor(() => expect(look.fullscreen()).toBe(true));
  });
});
