# Developing Tale

How to build, test, and release Tale. To install and use the app, see the [user guide](alpha.md).

Tale is a Tauri v2 application: a SolidJS and TypeScript interface over a Rust backend that owns files, SQLite, and audio. `AGENTS.md` at the repository root holds the architecture decisions and the rules the narration pipeline must keep.

## Requirements

- [Bun](https://bun.sh/) — the package manager (`bun.lock` is authoritative).
- Rust through `rustup`. `rust-toolchain.toml` pins the exact toolchain (with `rustfmt` and `clippy`), and rustup installs it on the first `cargo` call. The minimum supported version is `rust-version` in `src-tauri/Cargo.toml`.
- Tauri v2 system dependencies for your OS. On Linux: `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, and `patchelf`.
- Optional, for the full local gate: `just`, `cargo-nextest`, and `cargo-deny`.

```bash
cargo install cargo-binstall
cargo binstall just cargo-nextest cargo-deny
```

## Quick start

```bash
just setup   # bun install + install Git hooks
just dev     # full desktop app with HMR
```

`bun run dev` serves the Vite web shell only. Anything that calls a Tauri command, touches the filesystem, or uses audio needs the desktop runtime.

Dev-only reader states gallery: open <http://localhost:1420/?gallery> with the Vite dev server running — see [dev-gallery.md](dev-gallery.md) for the fixture matrix, how to add a fixture, and the production-exclusion check.

## Commands

| Command | What it runs |
| --- | --- |
| `just dev` | `bun run tauri dev --features neural-tts` |
| `just build` | `./scripts/bundle-appimage.sh` (Linux AppImage with narration) |
| `just fmt` | Biome and rustfmt, writing changes |
| `just check` | Biome, `tsc --noEmit`, `cargo fmt --check`, Clippy with `-D warnings` |
| `just test` | Vitest and `cargo nextest run` |
| `just bindings` | Regenerate `src/bindings.ts` from Rust |
| `just check-bindings` | Regenerate bindings and fail if the committed file drifted |
| `just bench` | Criterion benchmarks |
| `just audit` | `cargo deny check` (advisories, licenses, bans, sources) |
| `just hooks-install` | Install the Lefthook Git hooks |
| `just coverage` | Rust line-coverage summary (needs `cargo-llvm-cov`) |
| `just ci` | The full local equivalent of CI |

The same entry points exist without `just`: `bun run check`, `bun run test`, `bun run bindings`, and `bun run hooks:install`.

## Typed IPC

Rust commands are registered with `tauri-specta`, which generates `src/bindings.ts`. The frontend only learns command names and payload shapes from that file:

```ts
import { commands } from "./bindings";

const message = await commands.greet("Ada");
```

Rules:

- Never hand-edit `src/bindings.ts`; it is generated and excluded from Biome.
- Add a command in `src-tauri/src/commands/mod.rs` with `#[tauri::command]` and `#[specta::specta]`, register it in that module's `specta_builder` / `collect_commands![...]`, then run `just bindings`.
- Debug builds re-export bindings at startup, so `just dev` keeps the file current.
- CI runs `just check-bindings`: a Rust signature change without a regenerated bindings file fails the build.

## Errors and logging

- `AppError` (`src-tauri/src/error.rs`) is the domain error enum (`Tts`, `Database`, `Document`, `Validation`, `Io`, `NotFound`, `Internal`). It implements `thiserror::Error`, `Serialize`, and `specta::Type`, so the frontend receives a typed envelope instead of a stack trace.
- `tracing` writes to stdout during development and to a daily rotating file under the OS app log directory (`~/.local/share/com.kevin.tale/logs` on Linux).
- `tauri-plugin-log` captures webview logs; its permission is declared in `src-tauri/capabilities/default.json`.
- `unwrap`, `expect`, and `panic` are denied in production code by the `[lints.clippy]` table in `src-tauri/Cargo.toml`; tests opt out through `cfg_attr(test, ...)` in `lib.rs`.

## Reader and cover behavior

- PDF pages render with a bundled PDF.js worker. If a PDF cannot be rendered, the reader can fall back to extracted text without overwriting an exact PDF checkpoint.
- Library cards use declared EPUB raster covers or render the first physical page of a PDF. If rendering fails, Tale can use an embedded PDF thumbnail or a generated cover.
- Covers are WebP thumbnails, at most 256 pixels on either side and 256 KiB, in a disposable app cache separate from the SQLite library. Cover access is scoped to saved library IDs and matching content hashes.
- The bundled public-domain samples are separate from imported books; their favorites and positions last only for the session.
- Builds without the `neural-tts` feature have no speech providers, so **Play** stays disabled rather than simulating audio.

## App logo

`public/tale.svg` is the only source: the sidebar and the web page load it directly, and the installer icons in `src-tauri/icons/` are generated from it. After changing it, generate the set outside the repository and copy over the files that already exist in `src-tauri/icons/`; the command also emits mobile icons that Tale does not use.

```bash
bun run tauri icon public/tale.svg -o "$(mktemp -d)"
```

## Interaction policy

Controls are native-first: platform elements keep their semantics, keyboard behavior, and shared
`:focus-visible` ring, and a headless primitive is only evaluated for a demonstrated custom
interaction requirement. See [interaction-policy.md](interaction-policy.md).

## Lint and supply chain

- Frontend: Biome 2 with the recommended preset is the only linter and formatter; there is no ESLint or Prettier. Generated bindings and `src/assets/**` are excluded.
- CSS diagnostics: `bunx biome lint src/styles src/ui` reports CSS rules without formatting; the warning policy and limits are documented in [css-diagnostics.md](css-diagnostics.md).
- Rust: `rustfmt` plus Clippy with `pedantic` warnings and `unwrap_used`, `expect_used`, and `panic` denied, configured once in the `[lints.clippy]` table of `src-tauri/Cargo.toml` so every target (lib, bins, benches, build script) is covered. Tests opt out of the panic lints through `cfg_attr(test, ...)` in `lib.rs`.
- Supply chain: `src-tauri/deny.toml` checks advisories, the license allow-list, duplicate versions, wildcard dependencies, and unknown registries or Git sources.

## Tests and benchmarks

- Rust tests run under `cargo nextest run`; the `ci` profile in `src-tauri/.config/nextest.toml` also writes JUnit to `src-tauri/target/nextest/ci/junit.xml`. Parser invariants use `proptest`, and EPUB/PDF fixture writers live in `src-tauri/src/test_support.rs`. Snapshots use `insta`. Record or accept snapshots with `INSTA_UPDATE=always` or `cargo insta review` (from `cargo-insta`).
- `src-tauri/benches/hash.rs` benchmarks the blake3 hashing seed with Criterion.
- Vitest, `@solidjs/testing-library`, and jsdom cover the Solid shell.
- `/usr/bin/python3 -B tests/webkit_page_clicks.py` exercises real EPUB page clicks, text selection, keyboard navigation, and script blocking in the system WebKitGTK. It requires GTK/WebKit introspection, Xwayland, xdotool, and a Wayland session; it uses an isolated display, ephemeral browser data, a fixture book, and a private Vite port rather than the running app.
- Add `--security` to that native command to run the publisher-payload corpus through the real EPUB archive loader, including SVG-spine content and attempted JavaScript/blob document navigation.

Local measurement on this machine: `blake3/5MiB` ≈ 1.58 ms (~3.1 GiB/s). Treat it as a regression baseline, not a portable promise.

## Git hooks and commits

`just hooks-install` installs the Lefthook hooks:

- **pre-commit** formats staged TS/TSX/CSS/JSON with Biome and staged Rust with rustfmt, then re-stages the fixed files.
- **commit-msg** validates Conventional Commits through commitlint, for example `feat(tts): add kokoro queue` or `fix(pdf): handle hyphenated line breaks`.

Hooks are opt-in so CI and fresh clones never fail because a hook binary is missing.

## CI and releases

- `.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and manual dispatch: frozen Bun install, the pinned Rust toolchain, Rust cache, Linux Tauri libraries, `just check`, Vitest, Rust tests through `cargo llvm-cov nextest --profile ci` (coverage summary in the log; JUnit and lcov kept as the `rust-test-results` artifact, nothing sent to an external service), bindings drift, and `cargo deny`. A separate job runs `cargo check` on the declared `rust-version`. On pull requests and manual dispatch, a Windows job builds the NSIS installer with `neural-tts`, keeps it for 7 days as the `tale-windows-installer` artifact, and a second one runs the Rust tests. The installer is for testing, not for release.
- `.github/workflows/release.yml` runs on `v*.*.*` tags or manual dispatch and builds a draft GitHub Release for Linux, macOS (arm64 and x64), and Windows through `tauri-action`.

Updater artifacts are opt-in and the default build does not require a signing key. To publish an `updater.json` manifest and signed update bundles:

1. Generate a Tauri signing key (`bun run tauri signer generate`).
2. Add `TAURI_SIGNING_PRIVATE_KEY` and, when the key has a password, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as repository secrets.
3. Set `bundle.createUpdaterArtifacts` to `true` in `src-tauri/tauri.conf.json`.

Without the key, releases still build and publish the platform installers.
