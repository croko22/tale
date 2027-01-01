import { Icon } from "../ui/Icon";

/** First visit: what Tale does, how to add a book, and a sample to try. */
export function WelcomeBanner(props: { onAddBooks: () => void; onExplore: () => void }) {
  return (
    <section class="welcome-banner" aria-label="Welcome">
      <div class="welcome-copy">
        <h2>Read it, or have it read to you</h2>
        <p>
          Add an EPUB or PDF and press Play. Tale speaks on this computer and lights the sentence it
          is on.
        </p>
        <div class="welcome-actions">
          <button type="button" class="primary-button" onClick={() => props.onAddBooks()}>
            <Icon name="plus" size={18} /> Add books
          </button>
          <button type="button" class="text-button" onClick={() => props.onExplore()}>
            Try a sample <Icon name="arrow" size={18} />
          </button>
        </div>
      </div>
      <div class="welcome-page" aria-hidden="true">
        <span>The first lantern was lit</span>
        <span class="lit">before the harbor bells had finished</span>
        <span>their slow evening round.</span>
      </div>
    </section>
  );
}
