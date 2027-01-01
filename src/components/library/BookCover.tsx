import { Show } from "solid-js";
import type { SampleBook } from "../../samples";

/** Serial-cover artwork shared by sample cards, player bars, and imported records. */
export function BookCover(props: {
  edition: string;
  title: string;
  author?: string | null;
  ornament?: string;
  year?: string | number;
  tone?: SampleBook["tone"] | "imported";
  compact?: boolean;
}) {
  return (
    <div
      class={`book-cover ${props.tone ?? ""}${props.compact ? " compact" : ""}`}
      aria-hidden="true"
    >
      <span class="cover-edition">{props.edition}</span>
      <span class="cover-title">{props.title}</span>
      <span class="cover-ornament">{props.ornament}</span>
      <span class="cover-author">{props.author}</span>
      <Show when={props.year}>
        <span class="cover-year">{props.year}</span>
      </Show>
    </div>
  );
}
