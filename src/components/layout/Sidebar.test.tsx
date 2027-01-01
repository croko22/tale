import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryFilter } from "../../library";
import { filters, Sidebar } from "./Sidebar";

let viewport: MediaQueryList;

beforeEach(() => {
  viewport = Object.assign(new EventTarget(), {
    matches: false,
    media: "(max-width: 600px)",
  }) as MediaQueryList;
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => viewport),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function resize(narrow: boolean) {
  Object.defineProperty(viewport, "matches", { value: narrow, configurable: true });
  viewport.dispatchEvent(new Event("change"));
}

function setup() {
  const onNavigate = vi.fn();
  const [filter, setFilter] = createSignal<LibraryFilter>("reading");
  const [sampleOpen, setSampleOpen] = createSignal(false);
  const [readerOpen, setReaderOpen] = createSignal(false);
  render(() => (
    <Sidebar
      activeFilter={filter()}
      sampleOpen={sampleOpen()}
      readerOpen={readerOpen()}
      count={(item) => filters.findIndex((entry) => entry.id === item) + 1}
      onNavigate={(next) => {
        onNavigate(next);
        setFilter(next);
        setSampleOpen(false);
        setReaderOpen(false);
      }}
    />
  ));
  return { onNavigate, setSampleOpen, setReaderOpen };
}

describe("sidebar", () => {
  it("opens the settings when there are some, also from the collapsed rail", async () => {
    setup();
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
    cleanup();

    const onSettings = vi.fn();
    render(() => (
      <Sidebar
        activeFilter="all"
        sampleOpen={false}
        readerOpen={false}
        count={() => 0}
        onNavigate={() => undefined}
        onSettings={onSettings}
      />
    ));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(onSettings).toHaveBeenCalledTimes(2);
  });

  it("shows the app logo with the name, and alone in the collapsed rail", async () => {
    setup();
    const brand = screen.getByRole("img", { name: "tale" });
    expect(brand.querySelector("img")).toHaveAttribute("src", "/tale.svg");
    expect(brand).toHaveTextContent("tale.");

    await userEvent.setup().click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(brand.querySelector("img")).toHaveAttribute("src", "/tale.svg");
    expect(brand).not.toHaveTextContent("tale.");
  });

  it("toggles an accessible rail without changing the active filter or counts", async () => {
    const { onNavigate } = setup();
    const user = userEvent.setup();
    const toggle = screen.getByRole("button", { name: "Collapse sidebar" });
    const navigation = screen.getByRole("navigation");
    const sidebar = screen.getByRole("complementary");
    expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", navigation.id);
    expect(navigation.id).not.toBe("");
    for (const [index, item] of filters.entries()) {
      const button = screen.getByRole("button", { name: item.label });
      expect(within(button).getByText(item.label)).toBeVisible();
      expect(within(button).getByText(String(index + 1))).toBeVisible();
    }
    expect(screen.getByRole("button", { name: "Currently reading" })).toHaveAttribute(
      "aria-current",
      "true",
    );

    await user.click(toggle);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(toggle).toHaveAttribute("aria-controls", navigation.id);
    for (const item of filters) {
      const button = screen.getByRole("button", { name: item.label });
      expect(button.querySelector(".nav-count")).not.toBeInTheDocument();
      expect(button.querySelector(".nav-text")).not.toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Currently reading" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(onNavigate).not.toHaveBeenCalled();

    await user.click(toggle);
    expect(toggle).toHaveAccessibleName("Collapse sidebar");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      within(screen.getByRole("button", { name: "Currently reading" })).getByText("2"),
    ).toBeVisible();
  });

  it("shows collapsed filter tooltips on hover and keyboard focus", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const allBooks = screen.getByRole("button", { name: "All books" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.hover(allBooks);
    expect(screen.getByRole("tooltip")).toHaveTextContent("All books");
    await user.unhover(allBooks);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    allBooks.focus();
    expect(screen.getByRole("tooltip")).toHaveTextContent("All books");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole("tooltip")).toHaveTextContent("Currently reading");
  });

  it.each(filters)(
    "preserves the existing $label navigation callback expanded and collapsed",
    (item) => {
      const { onNavigate } = setup();
      fireEvent.click(screen.getByRole("button", { name: item.label }));
      expect(onNavigate).toHaveBeenLastCalledWith(item.id);
      fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
      fireEvent.click(screen.getByRole("button", { name: item.label }));
      expect(onNavigate).toHaveBeenCalledTimes(2);
      expect(onNavigate).toHaveBeenLastCalledWith(item.id);
      expect(screen.getByRole("button", { name: item.label })).toHaveAttribute(
        "aria-current",
        "true",
      );
      expect(screen.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    },
  );

  it.each(["sample", "reader"] as const)(
    "keeps collapse choice and existing active-state semantics through the %s route",
    (route) => {
      const { onNavigate, setSampleOpen, setReaderOpen } = setup();
      fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
      if (route === "sample") setSampleOpen(true);
      else setReaderOpen(true);
      expect(screen.getByRole("button", { name: "Currently reading" })).not.toHaveAttribute(
        "aria-current",
      );
      expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Favorites" }));
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith("favorites");
      expect(screen.getByRole("button", { name: "Favorites" })).toHaveAttribute(
        "aria-current",
        "true",
      );
      expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
    },
  );

  it("defaults narrow windows to a rail without replacing the wider preference", () => {
    setup();
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    resize(true);
    expect(screen.getByRole("complementary")).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
    resize(false);
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    resize(true);
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    resize(false);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
  });

  it("starts narrow windows collapsed and cleans up the media listener", () => {
    resize(true);
    const removeListener = vi.spyOn(viewport, "removeEventListener");
    setup();
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
    cleanup();
    expect(removeListener).toHaveBeenCalledWith("change", expect.any(Function));
  });

  it("removes the entire listening teaser in both modes", () => {
    setup();
    const assertAbsent = () => {
      expect(screen.queryByText("Made for listening.")).not.toBeInTheDocument();
      expect(screen.queryByText("Your books, one sentence at a time.")).not.toBeInTheDocument();
      expect(screen.queryByText("Audio engines coming next")).not.toBeInTheDocument();
      expect(document.querySelector(".sidebar-note")).not.toBeInTheDocument();
    };
    assertAbsent();
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    assertAbsent();
  });
});
