# Measure EPUB pages inside scriptless source documents

Use the pinned official Foliate EPUB package/resource loader, but render sanitized sections in our own publisher-script-free frames: the upstream paginator's book-wide locations count bytes rather than visible pages. Measuring each linear section at the same viewport gives actual whole-book page totals, while versioned source-text anchors preserve reading position independently of reflow; this costs upfront layout work and retains the bounded book's section documents while it is open.

The new locator contains the imported content hash, source section identity, text offset and matching text (or a source image index for an image-only page), not a display page number. Unsupported legacy or mismatched checkpoints fail visibly without writing progress; existing records are not migrated or reset on open.

## Native WebKit interaction

WebKitGTK suppresses parent-installed event listeners inside an iframe whose sandbox omits `allow-scripts`. The reader therefore uses `allow-same-origin allow-scripts` so host-owned click and keyboard callbacks run. Publisher code remains prohibited: sections are sanitized before attachment, and their first head element is a reader-owned CSP with `script-src 'none'`. Imported script elements, event attributes, nested frames, forms, navigation metadata, and remote resources remain removed or blocked. The sandbox still denies popups and top-level navigation. Native page-surface clicks and attempts to execute inserted scripts must both be tested; Chromium-only navigation tests do not establish WebKit behavior.
