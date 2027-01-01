import { Icon } from "../ui/Icon";

/** Fullscreen indicator shown while books are dragged over the window. */
export function DropOverlay() {
  return (
    <div class="drop-overlay" role="status">
      <span class="drop-overlay-icon">
        <Icon name="book" size={34} />
      </span>
      <strong>Drop to add to your library</strong>
      <span>EPUB, PDF, or a folder of them</span>
    </div>
  );
}
