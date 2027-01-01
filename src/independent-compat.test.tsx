import { writeFileSync } from "node:fs";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import App from "./App";

const mocks = vi.hoisted(() => {
  const book = {
    id: 7,
    contentHash: "compat",
    format: "pdf",
    path: "/fixture.pdf",
    title: "Compatibility PDF",
    author: "Author",
    coverPath: null,
    favorite: false,
    status: "reading",
    addedAt: 1,
    updatedAt: 1,
    available: true,
    progress: null,
  };
  return {
    book,
    readBook: vi.fn(async () => ({
      status: "ok",
      data: {
        bookId: 7,
        format: "pdf",
        chapterIndex: 0,
        nextCursor: null,
        chapter: {
          title: "Page One",
          paragraphs: ["First preserved sentence. Second preserved sentence."],
        },
      },
    })),
    setBookProgress: vi.fn(
      async (_id: number, locator: string, locatorVersion: number, sentenceIndex: number) => ({
        status: "ok",
        data: { ...book, progress: { locator, locatorVersion, sentenceIndex, updatedAt: 2 } },
      }),
    ),
  };
});
vi.mock("./bindings", () => ({
  commands: {
    listBooks: async () => ({ status: "ok", data: [mocks.book] }),
    readBook: mocks.readBook,
    setBookProgress: mocks.setBookProgress,
    flushProgress: async () => ({ status: "ok", data: null }),
  },
}));

it("preserves public PDF and sample outputs", async () => {
  render(() => <App />);
  fireEvent.click(await screen.findByRole("button", { name: "Open Compatibility PDF" }));
  await screen.findByRole("button", { name: "First preserved sentence." });
  const pdf = {
    text: screen.getByRole("region", { name: "Book text" }).textContent,
    play: screen.getByRole("button", { name: "Play" }).hasAttribute("disabled"),
  };
  expect(pdf).toEqual({ text: "First preserved sentence.Second preserved sentence.", play: true });
  fireEvent.click(screen.getByRole("button", { name: "Next sentence" }));
  expect(
    screen.getByRole("button", { name: "Second preserved sentence." }).getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Back to library" }));
  fireEvent.click(await screen.findByRole("button", { name: "Open Pride and Prejudice" }));
  const sample = screen.getByRole("region", { name: "Book text" }).textContent;
  if (process.env.EPUB_COMPAT_OUTPUT)
    writeFileSync(process.env.EPUB_COMPAT_OUTPUT, JSON.stringify({ pdf, sample }));
  expect(sample).toContain("It is a truth universally acknowledged");
});
