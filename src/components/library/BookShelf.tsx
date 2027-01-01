import type { JSX } from "solid-js";

/** Shelf section wrapper: heading, optional tools, and shelf content. */
export function BookShelf(props: {
  class?: string;
  label: string;
  title: string;
  description: string;
  tools?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class={`shelf${props.class ? ` ${props.class}` : ""}`} aria-label={props.label}>
      <div class="shelf-heading">
        <div>
          <h2>{props.title}</h2>
          <p>{props.description}</p>
        </div>
        {props.tools}
      </div>
      {props.children}
    </section>
  );
}
