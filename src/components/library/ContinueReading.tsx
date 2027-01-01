import type { Book_Serialize } from "../../bindings";
import { Icon } from "../ui/Icon";
import { ImportedBookCover } from "./ImportedBookCover";

/** The book most recently read, one press away. */
export function ContinueReading(props: { book: Book_Serialize; onOpen: () => void }) {
  return (
    <section class="continue" aria-label="Continue reading">
      <ImportedBookCover book={props.book} />
      <div class="continue-copy">
        <p>Continue reading</p>
        <h2>{props.book.title}</h2>
        <p>{props.book.author ?? "Unknown author"}</p>
      </div>
      <button type="button" class="primary-button" onClick={() => props.onOpen()}>
        <Icon name="book" size={18} /> Continue
      </button>
    </section>
  );
}
