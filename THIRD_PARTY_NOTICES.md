# Third-party notices — Tale 0.1.0-alpha.16

Tale's own source is MIT licensed (`LICENSE`). A narrated Linux or Windows build
additionally includes the components below, and the PDF reader bundles the
frontend dependency recorded under “Bundled frontend dependency: PDF.js”. The
reader's menus bundle “Bundled frontend dependency: Ark UI”. This
file records the exact source each one came from; it is not a legal opinion.

## Linked native runtime

The `neural-tts` build links `sherpa-onnx` 1.13.8 as a static Linux x64
or Windows x64 archive. Its own build files pin these exact sources:

| Component | Exact source | Licence |
| --- | --- | --- |
| sherpa-onnx 1.13.8 | https://github.com/k2-fsa/sherpa-onnx/archive/refs/tags/v1.13.8.tar.gz (sha256 `b0374cc56dbc186d442ae73d5de743bb092470b640c4c50ce7b029044c0c4fa8`) | Apache-2.0 |
| espeak-ng fork used for Piper phonemes | commit `ed530aa113046142eb5115cf2fc9157854d0ffe1` of https://github.com/csukuangfj/espeak-ng (archive sha256 `e4e262cbe34f7fe21f91f1ba3397f2728e1f30eafbae7853f2b753a9ed13f0dd`) | GPL-3.0-or-later |
| piper-phonemize | commit `f3ff95afc03640bc1399e113e83361192a2fafb4` of https://github.com/csukuangfj/piper-phonemize (archive sha256 `d9cca4e2bdc7d6dd8dffb96a4668283dbd3f77a9c194a3e530c1e8eba9406a5d`) | MIT |
| ONNX Runtime 1.28.2 static (Linux x64, glibc 2.17) | https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-linux-x64-static_lib-1.28.2-glibc2_17.zip (sha256 `2dada92465b40a16fb5011956d93eaf90e3091cf621a953e5371a5e6a687794e`), built from https://github.com/microsoft/onnxruntime/tree/v1.28.2 | MIT |
| ONNX Runtime 1.28.2 static (Windows x64, static CRT) | https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-win-x64-static_lib-MT-Release-1.28.2.tar.bz2 (sha256 `77c6cc2a419828f450a570851d7d6d2385523c411dbe858f841a4c7338a78881`), built from https://github.com/microsoft/onnxruntime/tree/v1.28.2 | MIT |

espeak-ng is GPL-3.0-or-later. A build that incorporates it must be accompanied
by the corresponding source and its licence text.

### How the corresponding source is produced

`scripts/alpha-source.sh [output-dir]` downloads those exact archives, verifies
each SHA-256, adds the ONNX Runtime source archive for the version whose prebuilt
static library is linked, snapshots the exact Tale commit with `git archive`
(`TALE_SOURCE_REF`), and writes `SHA256SUMS` together with the notices,
`REBUILDING.md` and `LICENSE`. That directory is the corresponding-source
companion for a published narration build. The espeak-ng data files used at
runtime are built from the same pinned espeak-ng source.

The compilation settings used by sherpa-onnx 1.13.8 for that archive are in
`cmake/espeak-ng-for-piper.cmake` and `cmake/piper-phonemize.cmake` inside the
sherpa-onnx archive: tests, async, mbrola, libsonic, libpcaudio, klatt and the
speech player are disabled; `EXTRA_cmn` and `EXTRA_ru` are enabled; the espeak
executable is not built.

## Downloaded voice assets

| Asset | Licence evidence |
| --- | --- |
| `vits-piper-en_US-ljspeech-medium` | https://brycebeattie.com/files/tts/ states “License: public domain”; https://keithito.com/LJ-Speech-Dataset/ states “There are no restrictions on its use.” |
| `kokoro-en-v0_19` | Apache-2.0 `LICENSE` inside the archive; https://huggingface.co/hexgrad/kLegacy is published as Apache-2.0. Its `espeak-ng-data` is GPL-3.0-or-later. |

The archive size, SHA-256 and per-file manifest are pinned in
`src-tauri/src/voices/mod.rs` and `src-tauri/src/voices/kokoro.rs`; the installed generation is re-verified before
the native runtime opens the model.

## Bundled frontend dependency: PDF.js

The PDF reader uses the prebuilt browser distribution of PDF.js.
It is pinned exactly in `package.json` and `bun.lock`; `bun install
--frozen-lockfile` reproduces it from the npm tarball below.

| Component | Exact source | Licence |
| --- | --- | --- |
| pdfjs-dist 5.6.205 | https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-5.6.205.tgz (sha512 `sha512-tlUj+2IDa7G1SbvBNN74UHRLJybZDWYom+k6p5KIZl7huBvsA4APi6mKL+zCxd3tLjN5hOOEE9Tv7VdzO88pfg==`, sha1 `091023a47811bd9fed074fe49c52bd2dc30bb0bf`, 10,379,577 bytes) | Apache-2.0 |

The npm registry publishes no LTS dist-tag for this package; 5.6.205 is the
specific version downloaded, byte-verified and tested for this reader. The
tarball was published by npm trusted publishing with SLSA provenance
(https://registry.npmjs.org/-/npm/v1/attestations/pdfjs-dist@5.6.205, predicate
`https://slsa.dev/provenance/v1`) from upstream commit
`ada343803945d977b9a1be8e72184b0422f8e5d1` of
https://github.com/mozilla/pdf.js. The package declares no install lifecycle
scripts.

The package ships its own licence texts; the build must keep them with the
distributed assets:

| Bundled component | Licence evidence inside the package |
| --- | --- |
| PDF.js browser build and worker (`build/pdf*.mjs`) | `LICENSE` (Apache-2.0) |
| Adobe CMap resources (`cmaps/`) | `cmaps/LICENSE` (BSD-style Adobe notice) |
| ICC profiles (`iccs/`) | `iccs/LICENSE` (CC0-1.0) |
| Foxit and Liberation standard fonts (`standard_fonts/`) | `standard_fonts/LICENSE_FOXIT` (BSD-3-Clause) and `standard_fonts/LICENSE_LIBERATION` (SIL OFL 1.1) |
| JBIG2, JPEG 2000 and QCMS WASM decoders (`wasm/`) | `wasm/LICENSE_JBIG2` and `wasm/LICENSE_OPENJPEG` (BSD-2-Clause), `wasm/LICENSE_QCMS` (MIT) |

PDF.js declares `@napi-rs/canvas` and `node-readable-to-web-readable-stream`
as optional dependencies for its Node entry point. The Tauri reader imports
only the browser build, so neither is part of the shipped application; they
are present in `bun.lock` because a plain `bun install --frozen-lockfile`
resolves the package's optional metadata. They are not native runtime
dependencies of Tale.

## Bundled frontend dependency: Ark UI

The reader's context menu and note box use Ark UI, pinned in `package.json` and
`bun.lock`. Each package carries its full license text in its `LICENSE` file.

| Component | License |
| --- | --- |
| @ark-ui/solid 5.40.3 | MIT, Copyright (c) 2024 Chakra UI |
| Zag (`@zag-js/*`) 1.49.2 | MIT, Copyright (c) 2021 Chakra UI |
| Floating UI (`@floating-ui/*`) | MIT, Copyright (c) 2021-present Floating UI contributors |

## Other Rust dependencies

`just audit` runs `cargo deny` over the default build. The allow-list in
`src-tauri/deny.toml` deliberately excludes GPL, so the `neural-tts` feature is
outside the audited default build and is covered by this file instead.
