# Tale reading

Language for the book-reading experience.

## Language

**Book structure**:
The book's own organization into sections, headings, paragraphs, and other content. A sentence boundary alone is not a paragraph boundary.
_Avoid_: Sentence-per-paragraph layout as a substitute for book structure.

**Reader page**:
The portion of a reflowable book that fits on one reading screen. Its boundaries can change with the window size and reading settings; it is not a chapter or a permanent location in the book.
_Avoid_: Chapter or saved position as synonyms for reader page.

**Reading position**:
The place in the book marked by the first visible text on the reader's current page. It identifies text rather than a page number, so it remains meaningful when the layout changes.
_Avoid_: Page number as a synonym for reading position.

**Highlight**:
A colored passage the reader marked, optionally carrying a note. It identifies text within one section or PDF page, so it survives layout changes, and it is separate from the passage being spoken.
_Avoid_: Highlight for the spoken sentence; bookmark as a synonym.

**Narration view**:
The latest spoken chunk plus the identity of the reader showing that book, published to whichever reader is on screen. It is a state claim rather than a keypress: a newer claim replaces an older one, it survives a busy save, and it is re-applied after the layout changes.
_Avoid_: Queue of follow events; playback position as a synonym.
