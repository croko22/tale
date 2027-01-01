# Dev reader states gallery

Dev-only page for inspecting the real reader UI across fixtures and themes. It renders the
production `ImportedReader` against injected gateways: no Tauri IPC, no file picker, no
filesystem, and no persistence.

## Open it

```bash
bun run dev        # Vite web shell; just dev serves it too
```

Then visit <http://localhost:1420/?gallery>. Without the `?gallery` query the dev server
renders the normal app. Production builds exclude the gallery entirely (see
[Exclusion check](#exclusion-check-production)).

## What you see

Five fixtures × three themes = 15 previews, one column per theme:

| Fixture | State it pins |
| --- | --- |
| Loading | `open()` awaiting a gateway that never resolves |
| Ready at the start | First sentence of chapter one selected |
| Selected sentence | A saved sentence inside chapter two |
| Last chapter boundary | Last sentence of the last chapter; Next controls disabled |
| Error | `readBook` rejection surfaced in the reader and the player bar |

Every control is the real one: sentence buttons, Previous/Next sentence, Previous/Next
chapter, the theme switch, and Back to library. **Reset** closes and reopens the preview,
restoring the fixture's initial state without touching any other preview.

## Add a fixture

1. Extend `src/dev/gallery-fixtures.ts`: add a state to `GalleryFixtureState` and build its
   entry in `galleryFixtures()` (label, hint, gateway behavior), reusing `fixtureBook`,
   `fixtureProgress`, and the existing gateway patterns.
2. Cover it in `src/dev/gallery.test.tsx`; the suite asserts the full matrix, so a new
   fixture must render in all three themes.
3. Run `just test-frontend`.

The fixtures stay out of production: they live under `src/dev/` and are only reachable
through the gated dynamic import in `src/index.tsx`.

## Checks

- `just test-frontend` — Vitest suite, gallery interactions included.
- `just check-frontend` — Biome + `tsc --noEmit`.
- Desktop vs narrow: the matrix renders three columns on desktop and stacks into a single
  column at ≤1100px; resize the window to check both.
- Hover, keyboard focus, selected, and disabled states come from the production reader, so
  what you inspect here is what ships.

## Exclusion check (production)

The gallery must not reach a production bundle. After any change to the entry or `src/dev/`:

```bash
bun run build
grep -riE "tale-gallery-fixture|Gallery Fixture Book|gallery-stage" dist && echo "LEAK" || echo "clean"
ls dist/assets    # expect a single index-*.js and index-*.css pair
```

The entry stays gated only while `import.meta.env.DEV` is the first operand of the condition
in `src/index.tsx`; a source-shape guard test pins that form because a runtime function call
as the whole condition defeats the build's tree-shaking and ships the fixtures.

## Native-webview smoke (browser preview cannot prove these)

Run `just dev`, open the window devtools, and set the query on the loaded page
(`location.search = "?gallery"`), then check:

- [ ] The gallery renders inside the OS webview (WebKitGTK / WebView2 / WKWebView), not a white screen.
- [ ] No Tauri IPC or permission errors appear in the console; fixtures never call `invoke`.
- [ ] The reader topbar and the player bar stay inside each preview while scrolling (scrollport behavior differs between engines).
- [ ] Dark/Light/Sepia repaint the preview tokens correctly in the native engine.
- [ ] Shrinking the native window stacks the matrix into one column at ≤1100px without horizontal scroll.
