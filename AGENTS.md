# tale

ReadEra-style desktop reader. EPUB/PDF import and a hash-identified SQLite library are connected through typed Rust commands. Imported EPUBs use a structured reader; imported PDFs render pages with PDF.js and a selectable text layer, falling back to Rust text extraction. `src/samples.ts` contains separate bundled public-domain excerpts. Real TTS playback runs through the local Piper engine when built with the `neural-tts` feature; Kokoro is the second engine, pinned in `src-tauri/src/voices/kokoro.rs` and installed from the voice dialog. Do not present the application as the completed MVP.

## Stack decisions

- Tauri v2 + Rust backend. Keep the installer and idle RAM small; no Chromium/Node shell.
- SolidJS + TypeScript + Vite. This is Solid, not React: use `createSignal`/`createStore` and `<Show>`/`<For>`; no React hooks or VDOM patterns.
- TailwindCSS + shadcn/ui are intended but not installed. There is no `tailwind.config` and no styled component library; `@ark-ui/solid` supplies unstyled, accessible behavior for the reader's context menu and note box (Kobalte 2 needs Solid 2); styles are plain CSS under `src/styles/` (entry `src/styles/index.css`), with reader chrome in `src/ui/reader.css`.
- foliate-js supports the structured EPUB reader. PDF pages render with PDF.js and a selectable text layer, falling back to Rust text extraction when the source is rejected or PDF.js cannot initialize. Sentence highlighting uses stable text ranges.
- TTS providers behind one `TtsEngine` interface: the local Piper engine uses `sherpa-onnx` behind the `neural-tts` feature; the Kokoro `sherpa-onnx` provider sits behind the same feature, and no OS-voice or cloud provider is implemented. Both are `LocalModel` adapters of `LocalEngine` (`src-tauri/src/tts/local.rs`), which owns request checks, cancellation, runtime reloads, tempo, and trimming; a new local engine adds only an adapter and a module of pinned catalog entries beside `src-tauri/src/voices/piper.rs` and `kokoro.rs`.
- SQLite (`rusqlite`) in Rust stores library and progress data. Do not store durable reading state in localStorage/IndexedDB.
- Identify books by `blake3` content hash, not path. Persist reading positions using the existing progress contract; EPUB restoration also uses stable source anchors. Cover thumbnails are cached as bounded WebP files under the OS application cache directory, separate from SQLite library data.
- Rust contains the producer-consumer audio queue, a rodio output sink behind `neural-tts`, and the registered Piper engine behind that feature; Piper and Kokoro are the only providers.

## TTS pipeline (must not regress)

- Segment with `unicode-segmentation` in Rust or `Intl.Segmenter` in TS. A naive `split('.')` breaks on "Mr. Smith" and "3.14".
- Preserve the Rust producer-consumer queue design: synthesize sentence N+1 while N plays, targeting gapless playback and instant pause/resume in `neural-tts` builds with an installed Piper voice.
- `Narration` (`src-tauri/src/narration.rs`) owns the audio queue. Commands pass a `Control` to `accept`, which records start order and pause intent without blocking, then to `run` on the blocking pool; keep ordering rules inside it, not in commands. Tests start sessions with an injected output, without a device.
- Synthesized sentences are reused from a 64 MiB in-memory `AudioCache` owned by `Narration`. Anything that changes how a sentence sounds belongs in `Sound` (`src-tauri/src/audio/mod.rs`), which the queue, the cache key, and synthesis share; call `AudioCache::invalidate` when installed voice files change.
- `src-tauri/src/tts/enhance.rs` runs on the synthesis thread and must keep a sentence's exact length.
- Volume up to 100% is rodio's; the part over it is applied by `src-tauri/src/audio/amplify.rs` inside the queued source, which holds peaks under `CEILING`. Its peaks are followed when a sentence is appended: the audio callback must not allocate or wait. `Narration` enforces the stored volume limit.
- Show an optimistic status before sending the command: a cached sentence can start before the command returns. `src/audio/transport.ts` owns this and all playback command ordering, without Solid; `createNarration` adds signals, readers, voices, and settings. Send playback commands only through the transport.
- Map every chunk to a stable DOM range so the active sentence highlights during playback and reading position restores to the exact sentence.

## Commands

- `just setup` — `bun install` plus the Lefthook hook install (one-time).
- `just dev` — full desktop app. Use this for anything touching invoke, files, SQLite, or audio.
- `bun run dev` — Vite-only web shell; Tauri APIs are unavailable there.
- `just build` — desktop bundle. `bun run build` only emits the frontend into `dist/`.
- `just check` — Biome, `tsc --noEmit`, `cargo fmt --check`, and Clippy with `-D warnings`.
- `just test` — Vitest and `cargo nextest run`.
- `just bindings` — regenerate `src/bindings.ts`; `just check-bindings` fails on drift.
- `just bench` — Criterion benchmarks.
- `just audit` — `cargo deny check`.
- `just hooks-install` — install the pre-commit and commit-msg hooks.
- `just coverage` — Rust coverage summary via `cargo llvm-cov nextest` (CI runs it with the nextest `ci` profile, JUnit output).
- `just ci` — the full local CI equivalent.

## Typed IPC

- `src/bindings.ts` is generated by `tauri-specta`; never hand-edit it and never call `invoke("name")` with a hand-written string.
- Add a command in `src-tauri/src/commands/mod.rs` with `#[tauri::command]` and `#[specta::specta]`, register it in that module's `specta_builder` / `collect_commands![...]`, then run `just bindings`.
- Debug builds re-export bindings at startup. CI fails on drift through `just check-bindings`, which needs a committed baseline.

## Quality conventions

- Rust lints live in `[lints.clippy]` in `src-tauri/Cargo.toml`, not crate attributes: deny `clippy::unwrap_used`, `clippy::expect_used`, `clippy::panic`, warn `clippy::pedantic`; tests opt out through `cfg_attr(test, ...)` in `lib.rs`.
- `rust-toolchain.toml` pins the toolchain; `rust-version` in `Cargo.toml` is the minimum, checked by the CI `msrv` job.
- Return `AppError` (`src-tauri/src/error.rs`) instead of string errors; it implements `thiserror`, `Serialize`, and `specta::Type`.
- Application logs go through `tracing`; `logging::init` writes daily files under the OS app log directory through a background writer, keeps the newest 14, and returns a guard the app holds as managed state. Do not use `println!` for application logs.
- Rust public items and modules carry rustdoc and `//!` module docs; doc comments on specta types and commands flow into `src/bindings.ts`.
- Rust test fixtures (EPUB/PDF writers, log capture) live in `src-tauri/src/test_support.rs`; reuse them instead of new writers.
- Biome is the only TS/TSX/CSS/JSON linter and formatter. Generated bindings and `src/assets/**` are excluded.
- `just audit` reads `src-tauri/deny.toml`; extend the license allow-list only with justification.

## Tauri wiring gotchas

- Commands live in `src-tauri/src/commands/mod.rs`; call them through the generated `commands` object. Application setup and plugin wiring live in `src-tauri/src/app.rs`.
- Permissions are explicit in `src-tauri/capabilities/default.json`. A new plugin needs its Rust init and a capability entry, or its commands are denied at runtime.
- `src-tauri/src/main.rs` only calls `tale_lib::run()`; the crate lib is `tale_lib`, not `tale`.
- Vite is pinned to port 1420 with `strictPort` (HMR 1421 when `TAURI_DEV_HOST` is set) and ignores `src-tauri/**`; Rust changes rebuild through Tauri, not Vite HMR.
- `src-tauri/gen/` is generated. Change `tauri.conf.json` or the capabilities file instead.
- Cloud TTS keys and provider calls belong in Rust; never ship secrets in the Solid bundle.

## Layout

- `src/` — Solid app. `App.tsx` composes the shell; `components/` holds feature views, `primitives/` reactive helpers, `epub/` the structured reader, `annotations/` highlights and notes for both readers (painted with the CSS Custom Highlight API, never by changing the page's DOM), `styles/` the stylesheets, `samples.ts` the separate preview content, and `bindings.ts` generated IPC types.
- `src-tauri/src/` — `app.rs` wires Tauri; `commands/` exposes IPC; `library/` contains use cases; `infra/` contains SQLite and document adapters; `progress/`, `document/`, `tts/`, and `audio/` contain reading and playback infrastructure.
- `src-tauri/benches/`, `src-tauri/src/snapshots/` — Criterion benchmark and insta snapshots.
- `.github/workflows/` — `ci.yml` (quality gate) and `release.yml` (multi-OS draft release).
- `docs/alpha.md` is the user guide, `docs/development.md` the contributor guide; `README.md` stays short and user-first.
- `public/tale.svg` is the logo source; `src-tauri/icons/` is generated from it (see `docs/development.md`).
- `justfile`, `lefthook.yml`, `commitlint.config.mjs` — developer commands, Git hooks, and commit rules.
- `src-tauri/capabilities/`, `src-tauri/tauri.conf.json` — permissions and window/bundle config.
- `.agents/skills/`, `.claude/skills/` — installed `tauri-v2` and `solidjs` references. Load them before changing IPC/capabilities or Solid reactivity.
