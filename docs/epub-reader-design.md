# EPUB reader design

This design covers EPUB reading and stable position restoration. PDF rendering and TTS are separate.

Status: design confirmed and implementation authorized on 2026-11-05.

## Agreed scope

- Preserve book formatting when reading EPUBs.
- Provide chapter navigation and reliable position restoration.
- Keep PDF rendering and TTS outside this delivery.

## Reading experience

- Support reflowable EPUBs first; defer fixed-layout EPUBs.
- Preserve the book's structure, including headings, paragraphs, images, and emphasis, rather than presenting extracted sentences as separate paragraphs.
- A sentence boundary must not introduce a paragraph break. Text should wrap naturally within the original paragraph.
- ReadEra is the user's experience reference; this does not imply copying every ReadEra feature.
- Use page-by-page reading rather than continuous vertical scrolling. Reader pages adapt to the window and font size without introducing sentence-based paragraph breaks.
- Display whole-book page numbering at the bottom, using current page and total reader pages (for example, `12 / 240`), without restarting at chapter boundaries.
- Recalculate reader page numbers when the window or font size changes; these numbers describe the current layout, not permanent book locations.
- Automatically save the first visible text on each page when the reader turns a page; selecting a sentence is not required to save progress.
- Reopening returns to the saved text location, even when a font or window change places that text on a different reader page.
- Always track the latest reading position automatically, including navigation to another chapter, rather than retaining an earlier checkpoint. Normal restoration must target that latest text location, not an approximate page number.
- Reader font-size and Light/Sepia/Dark settings take priority over publisher text sizes and colors without flattening headings, paragraphs, images, or emphasis.

## Restoration failures

- If the exact saved text location cannot be recovered, preserve the saved checkpoint and show an error rather than guessing another location.
- Do not silently reset progress or overwrite the checkpoint because restoration failed.

## Implementation status

Implemented; see [Structured EPUB reading](epub-reader.md). PDF and sample-reader behavior remain outside this change.
