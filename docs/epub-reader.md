# Structured EPUB reading

Imported EPUBs open in a source-structured, page-by-page reader. PDFs and the bundled samples use their own readers.

## Reading and progress

- Use Previous/Next page or the arrow/Page Up/Page Down keys; the chapter selector navigates source sections.
- The bottom counter shows the current page and total pages across the whole book, recalculated for the current viewport and font size.
- Text size and Light/Sepia/Dark settings override publisher text sizes/colors without turning sentences into separate paragraphs.
- Page/chapter navigation saves a source location through the existing SQLite progress writer. Returning to the library waits for pending saves and flushes the writer.
- Resizing or changing appearance retains the text anchor rather than saving an unrelated new page beginning.

## Supported input and safety

Reflowable EPUBs are supported; fixed-layout publications report an unsupported-layout error. Original headings, paragraphs, images and emphasis remain in the source document.

Only a stored library ID can request archive bytes. The returned snapshot must match the imported BLAKE3 hash, and the backend limits compressed archives to 32 MiB, individual expanded entries to 16 MiB, cumulative expanded contents to 64 MiB, and entry count to 4,096. The renderer additionally bounds the linear reading order to 512 unique sections and 10,000 pages per section. Exceeding a limit reports an error, not truncated content.

Sections are sanitized before attachment. Their document CSP denies publisher scripts, connections, nested frames, forms and plugins; styles and embedded book assets are permitted without granting document filesystem or Tauri privileges. The iframe sandbox permits host-owned event callbacks so page clicks and keyboard navigation work in WebKitGTK; publisher script execution remains blocked by the document CSP. See [the architecture decision](adr/0001-scriptless-epub-pages.md).

New checkpoints use locator version 2, including source anchors for SVG covers; existing HTML-image anchor indexes retain their order. Fixed-layout declarations on individual linear spine items are rejected as well as package-level declarations. An existing version-1 sentence-list checkpoint or another location that cannot be restored exactly produces an error and remains unchanged. Do not delete the database or reset progress as an automatic recovery.

## Verification

Run `just check`, `just test` and `just bindings` for normal development checks. Bindings are generated, never edited manually; `just check-bindings` requires the generated candidate to be recorded in Git.

Real pagination cannot be established by jsdom. With Python 3 available, install the test browsers using `bunx playwright install chromium webkit`, then run `bun run test:browser`. Browser artifacts default to `/tmp/opencode/epub-browser-results`; set `EPUB_BROWSER_OUTPUT` to another external scratch directory when needed. `PLAYWRIGHT_BROWSERS_PATH` can point to a separately installed browser directory.

On Linux, `/usr/bin/python3 tests/webkit_smoke.py` uses the system WebKitGTK, GTK display and introspection packages. It creates an ephemeral web context, serves only synthetic EPUB data, starts and stops its own Vite process, and prints its retained scratch directory. It never opens the Tauri application profile or a real library database. Set `PYTHONDONTWRITEBYTECODE=1` to keep Python caches outside the source tree.

Targeted native regressions reuse that runner: `/usr/bin/python3 tests/webkit_blocker_recheck.py <kind>`, where `<kind>` is `appearance`, `svg-cover`, `svg-spine`, or `section-fixed`. These assert publisher-style overrides, SVG navigation/restoration, and rejection without progress writes.
