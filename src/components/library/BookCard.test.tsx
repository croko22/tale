import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book_Serialize } from "../../bindings";
import { ImportedBookCard } from "./BookCard";

const { readBookCover, readBookCoverCache, writeBookCoverCache } = vi.hoisted(() => ({
  readBookCover: vi.fn(),
  readBookCoverCache: vi.fn(),
  writeBookCoverCache: vi.fn(),
}));
vi.mock("../../bindings", () => ({
  commands: { readBookCover, readBookCoverCache, writeBookCoverCache },
}));

beforeEach(() => {
  readBookCover.mockReset().mockResolvedValue({ status: "ok", data: null });
  readBookCoverCache.mockReset().mockResolvedValue({ status: "ok", data: null });
  writeBookCoverCache.mockReset().mockResolvedValue({ status: "ok", data: null });
});
afterEach(() => vi.unstubAllGlobals());

const book: Book_Serialize = {
  id: 1,
  contentHash: "cover-fixture",
  format: "epub",
  path: "/books/novel.epub",
  title: "A Real Novel",
  author: "An Author",
  coverPath: null,
  favorite: false,
  status: "unread",
  addedAt: 1,
  updatedAt: 1,
  deletedAt: null,
  available: true,
  progress: null,
};

function setup(available = true, format: Book_Serialize["format"] = "epub") {
  const onOpen = vi.fn();
  const onToggleFavorite = vi.fn();
  const onStatusChange = vi.fn();
  const onLocate = vi.fn();
  const onTrash = vi.fn();
  const onRestore = vi.fn();
  const onDeletePermanently = vi.fn();
  render(() => (
    <ImportedBookCard
      book={{ ...book, available, format }}
      onOpen={onOpen}
      onToggleFavorite={onToggleFavorite}
      onStatusChange={onStatusChange}
      onLocate={onLocate}
      onTrash={onTrash}
      onRestore={onRestore}
      onDeletePermanently={onDeletePermanently}
    />
  ));
  return {
    onOpen,
    onToggleFavorite,
    onStatusChange,
    onLocate,
    onTrash,
    onRestore,
    onDeletePermanently,
  };
}

describe("imported book card", () => {
  it("opens from the extracted artwork as well as the title", async () => {
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn(() => "blob:real-cover");
        static revokeObjectURL = vi.fn();
      },
    );
    readBookCover.mockResolvedValue({
      status: "ok",
      data: { mimeType: "image/gif", bytes: [71, 73, 70] },
    });
    const { onOpen } = setup();
    const open = screen.getByRole("button", { name: "Open A Real Novel" });
    await waitFor(() =>
      expect(open.querySelector("img")).toHaveAttribute("src", "blob:real-cover"),
    );
    const image = open.querySelector("img");
    if (!image) throw new Error("Extracted cover not displayed");
    fireEvent.click(image);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(readBookCover).toHaveBeenCalledWith(book.id);
  });

  it("opens by clicking the cover or title without a separate Read book action", () => {
    const { onOpen } = setup();
    const open = screen.getByRole("button", { name: "Open A Real Novel" });
    fireEvent.click(open.querySelector(".book-cover") as HTMLElement);
    fireEvent.click(within(open).getByText("A Real Novel", { selector: ".book-title" }));
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Read book")).not.toBeInTheDocument();
  });

  it.each(["epub", "pdf"] as const)(
    "supports %s keyboard activation with independent favorite and status",
    async (format) => {
      const callbacks = setup(true, format);
      const user = userEvent.setup();
      const open = screen.getByRole("button", { name: "Open A Real Novel" });
      open.focus();
      await user.keyboard("{Enter} ");
      expect(callbacks.onOpen).toHaveBeenCalledTimes(2);
      await user.click(screen.getByRole("button", { name: "Add A Real Novel to favorites" }));
      await user.selectOptions(screen.getByRole("combobox"), "finished");
      expect(callbacks.onToggleFavorite).toHaveBeenCalledOnce();
      expect(callbacks.onStatusChange).toHaveBeenCalledWith("finished");
      expect(callbacks.onOpen).toHaveBeenCalledTimes(2);
    },
  );

  it("moves a shelf book to the trash", async () => {
    const { onTrash } = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Move A Real Novel to the trash" }));
    expect(onTrash).toHaveBeenCalledOnce();
  });

  it("restores a trashed book and requires confirmation to delete it", async () => {
    const onOpen = vi.fn();
    const onToggleFavorite = vi.fn();
    const onStatusChange = vi.fn();
    const onLocate = vi.fn();
    const onTrash = vi.fn();
    const onRestore = vi.fn();
    const onDeletePermanently = vi.fn();
    render(() => (
      <ImportedBookCard
        book={{ ...book, deletedAt: 12 }}
        onOpen={onOpen}
        onToggleFavorite={onToggleFavorite}
        onStatusChange={onStatusChange}
        onLocate={onLocate}
        onTrash={onTrash}
        onRestore={onRestore}
        onDeletePermanently={onDeletePermanently}
      />
    ));
    const user = userEvent.setup();

    expect(screen.getByRole("button", { name: "Open A Real Novel" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Add A Real Novel to favorites" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Restore A Real Novel" }));
    expect(onRestore).toHaveBeenCalledOnce();

    await user.click(screen.getByRole("button", { name: "Delete A Real Novel permanently" }));
    expect(onDeletePermanently).not.toHaveBeenCalled();
    expect(screen.getByText("This cannot be undone.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDeletePermanently).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete A Real Novel permanently" }));
    await user.click(
      screen.getByRole("button", { name: "Confirm permanent deletion of A Real Novel" }),
    );
    expect(onDeletePermanently).toHaveBeenCalledOnce();
  });

  it("keeps missing books disabled and Locate file available", async () => {
    const { onOpen, onLocate } = setup(false);
    const user = userEvent.setup();
    const open = screen.getByRole("button", { name: "Open A Real Novel" });
    expect(open).toBeDisabled();
    await user.click(open);
    expect(onOpen).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Locate file" }));
    expect(onLocate).toHaveBeenCalledOnce();
  });
});
