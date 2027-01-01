import { render } from "solid-js/web";
import type { Book_Serialize } from "../src/bindings";
import { ImportedBookCard } from "../src/components/library/BookCard";
import "../src/styles/index.css";
import artwork from "./cover-artwork.json";

let opens = 0;
const book: Book_Serialize = {
  id: 1,
  contentHash: "fixture",
  format: "pdf",
  path: "fixture.pdf",
  title: "Cover fixture",
  author: null,
  coverPath: null,
  favorite: false,
  status: "unread",
  addedAt: 0,
  updatedAt: 0,
  available: true,
  progress: null,
};
Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: { id: number }) => {
      if (command !== "read_book_cover") throw new Error(command);
      const fake = new Uint8Array(45);
      fake.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
      fake[19] = 1;
      fake[23] = 1;
      fake.set([73, 69, 78, 68, 174, 66, 96, 130], 37);
      return args.id === 1 ? artwork : { mimeType: "image/png", bytes: Array.from(fake) };
    },
  },
  coverOpens: () => opens,
});
render(
  () => (
    <>
      <ImportedBookCard
        book={book}
        onOpen={() => opens++}
        onToggleFavorite={() => {}}
        onStatusChange={() => {}}
        onLocate={() => {}}
      />
      <ImportedBookCard
        book={{ ...book, id: 2, title: "Corrupt" }}
        onOpen={() => opens++}
        onToggleFavorite={() => {}}
        onStatusChange={() => {}}
        onLocate={() => {}}
      />
    </>
  ),
  document.body,
);
