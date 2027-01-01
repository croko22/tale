import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { Gallery, mountGallery } from "./gallery";
import { galleryFixtures } from "./gallery-fixtures";

const THEMES = ["light", "sepia", "dark"] as const;

function preview(label: string, theme: string) {
  return screen.getByRole("article", { name: `${label} · ${theme}` });
}

describe("reader states gallery", () => {
  it("renders every fixture inside each themed host", () => {
    render(() => <Gallery />);

    expect(document.querySelectorAll("[data-fixture]")).toHaveLength(
      galleryFixtures().length * THEMES.length,
    );

    for (const theme of THEMES) {
      expect(screen.getByRole("region", { name: `${theme} theme previews` })).toBeInTheDocument();
      for (const fixture of galleryFixtures()) {
        const article = preview(fixture.label, theme);
        expect(article.querySelector(".gallery-stage")).toHaveAttribute("data-theme", theme);
      }
    }
  });

  it("selects sentences through the production reader inside a preview", async () => {
    render(() => <Gallery />);

    const article = preview("Ready at the start", "light");
    const text = await within(article).findByRole("region", { name: "Book text" });
    const sentences = within(text).getAllByRole("button");
    expect(sentences).toHaveLength(4);
    expect(sentences[0]).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(sentences[2]);
    expect(sentences[2]).toHaveAttribute("aria-pressed", "true");
    expect(sentences[0]).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(within(article).getByRole("button", { name: "Next sentence" }));
    expect(sentences[3]).toHaveAttribute("aria-pressed", "true");
  });

  it("shows chapter-navigation boundaries at both ends", async () => {
    render(() => <Gallery />);

    const ready = preview("Ready at the start", "light");
    await within(ready).findByRole("region", { name: "Book text" });
    expect(within(ready).getByRole("button", { name: "Previous chapter" })).toBeDisabled();
    expect(within(ready).getByRole("button", { name: "Next chapter" })).toBeEnabled();
    expect(within(ready).getByRole("button", { name: "Previous sentence" })).toBeDisabled();
    expect(within(ready).getByRole("button", { name: "Next sentence" })).toBeEnabled();

    const last = preview("Last chapter boundary", "light");
    await within(last).findByRole("heading", { name: "Chapter Three" });
    expect(within(last).getByRole("button", { name: "Next chapter" })).toBeDisabled();
    expect(within(last).getByRole("button", { name: "Next sentence" })).toBeDisabled();
    expect(within(last).getByRole("button", { name: "Previous chapter" })).toBeEnabled();
  });

  it("resets one preview without disturbing an already-used sibling", async () => {
    render(() => <Gallery />);

    const sibling = preview("Ready at the start", "light");
    const siblingText = await within(sibling).findByRole("region", { name: "Book text" });
    fireEvent.click(within(siblingText).getAllByRole("button")[2]);
    expect(within(siblingText).getAllByRole("button")[2]).toHaveAttribute("aria-pressed", "true");

    const target = preview("Selected sentence", "light");
    const text = await within(target).findByRole("region", { name: "Book text" });
    const sentences = within(text).getAllByRole("button");
    expect(sentences[1]).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sentences[0]);
    expect(sentences[0]).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(within(target).getByRole("button", { name: "Reset" }));

    await vi.waitFor(() => {
      const reopened = within(target).getByRole("region", { name: "Book text" });
      expect(within(reopened).getAllByRole("button")[1]).toHaveAttribute("aria-pressed", "true");
    });
    expect(within(siblingText).getAllByRole("button")[2]).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the loading fixture loading and surfaces the error fixture message", async () => {
    render(() => <Gallery />);

    const loading = preview("Loading", "light");
    expect(await within(loading).findByRole("status")).toHaveTextContent(
      "Opening “Gallery Fixture Book”…",
    );
    expect(within(loading).getByText("Opening the saved document…")).toBeInTheDocument();

    const error = preview("Error", "light");
    expect(await within(error).findByRole("alert")).toHaveTextContent(/unavailable/);
    expect(within(error).getByText("This book could not be opened.")).toBeInTheDocument();
    expect(within(loading).getByRole("status")).toBeInTheDocument();
  });

  it("switches the theme of a single preview through the reader switch", () => {
    render(() => <Gallery />);

    const article = preview("Ready at the start", "light");
    const stage = article.querySelector(".gallery-stage");
    expect(stage).toHaveAttribute("data-theme", "light");

    fireEvent.click(within(article).getByRole("button", { name: "Appearance" }));
    fireEvent.click(within(article).getByRole("button", { name: "Dark theme" }));
    expect(stage).toHaveAttribute("data-theme", "dark");

    const sibling = preview("Ready at the start", "sepia");
    expect(sibling.querySelector(".gallery-stage")).toHaveAttribute("data-theme", "sepia");
  });

  it("mounts through the gallery entry used by index.tsx", () => {
    const root = document.createElement("div");
    const dispose = mountGallery(root);
    expect(root.querySelectorAll("[data-fixture]")).toHaveLength(
      galleryFixtures().length * THEMES.length,
    );
    dispose();
  });
});
