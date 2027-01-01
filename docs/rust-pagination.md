# Chapter pagination over IPC

`read_book(id, cursor)` returns a `BookPage`, not an entire `BookContent`.
Generated TypeScript callers use `commands.readBook(id, cursor)`.

1. Pass `null` to start a new read of a saved library record.
2. Each response contains `bookId`, `format`, `chapterIndex`, `chapter`, and
   `nextCursor`. `chapterIndex` counts nonempty chapters from zero. EPUB spine
   items and PDF pages retain their original headings and fallback titles.
3. Pass `nextCursor` unchanged to continue. A null cursor in the **response**
   marks completion. Trailing empty sections can produce a final response with
   a null chapter; an entirely empty document remains an error.

Cursors are single-use and bound to the saved book id, path, and content hash.
They cannot select arbitrary paths or set offsets or extraction budgets.
Invalid, reused, evicted, or expired cursors return a `validation` envelope with
`invalid or expired chapter cursor; reopen the book`. Start again with null.
Unknown ids and unavailable files retain their existing errors. Reading never
updates library metadata or progress.

## Extraction and resource bounds

Rust retains the opened `DocumentSource` and advances it rather than extracting
the entire document and slicing it for each response. EPUB extraction reads only
the requested spine item and skips empty items as needed. PDF loading still
loads its document structure through lopdf; text extraction advances page by
page. No later chapter's text is extracted before it is requested.

Each retained source owns its cumulative text counter. The existing 8,000,000
character book limit therefore applies across pages, including text counted by
the adapters before whitespace normalization. The 1,000 section cap, 256 MiB
file cap, 4 MiB EPUB chapter cap, and 8 MiB PDF decompressed page-stream cap are
unchanged. A late extraction error invalidates that cursor; it does not reset
the counter and permit continuing past the limit.

The process-local continuation pool holds at most eight opened sources. Reads
idle for five minutes expire on the next pool access; new reads evict the
oldest inactive source when full. Extraction uses the blocking command path and
never holds the SQLite connection lock. Dropped frontend opens stop requesting
more pages; any abandoned source remains bounded by pool eviction and expiry.

## Reader compatibility

This is **IPC pagination, not lazy frontend loading**. The reader collects the
bounded responses during open, validates book identity, chapter order, and
continuation cycles, then displays the same complete reader UI. Invalid metadata
reports `The book returned an invalid chapter continuation.` without exposing
partial content or writing progress. The frontend still keeps the collected
text and segmented sentences in memory.

Sentence segmentation still uses `splitSentences`, global offsets still span
nonempty chapters, locators remain `chapter:N` with version 1, and saved progress
is clamped only after collection. Session generations discard stale successful
or failed opens, including reopening the same book. Closing waits for saves
before flushing; a stale close cannot clear a newer open. Sample reading is
unchanged.

Rust callers and benchmarks retain
`library::read_from_library(database, id) -> BookContent` as the full-read API,
with its previous content and error semantics. IPC alone uses
`library::read_page_from_library`.
