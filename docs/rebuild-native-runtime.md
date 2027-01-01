# Rebuilding the narrated runtime

This bundle accompanies a narrated Tale AppImage or Windows installer. It contains every upstream
archive that the linked speech runtime was built from, plus the exact Tale source
snapshot. It is not a legal opinion; it is the material needed to rebuild the
same native runtime.

## What is in the bundle

| File | Role |
| --- | --- |
| `Tale-source-<version>.tar.gz` | The exact Tale commit this release was built from. |
| `sherpa-onnx-1.13.8.tar.gz` | Voice inference runtime; its build files pin the next three entries. |
| `espeak-ng-<commit>.zip` | Grapheme-to-phoneme engine used by Piper voices. |
| `piper-phonemize-<commit>.zip` | Piper phonemization layer. |
| `onnxruntime-1.28.2-source.tar.gz` | Source of the ONNX Runtime version whose prebuilt static library is linked. |
| `onnxruntime-linux-x64-static_lib-*.zip` | The prebuilt static library linked into the Linux build. |
| `onnxruntime-win-x64-static_lib-*.tar.bz2` | The prebuilt static library linked into the Windows build. |
| `THIRD_PARTY_NOTICES.md`, `LICENSE` | Notices and licence texts that must travel with the app. |
| `SHA256SUMS` | Hashes of every file above. |

`sherpa-onnx` is pinned below 2.0.0 because 2.x removed the eSpeak-ng and
piper_phonemize frontend, which Piper VITS models need to tokenize text.

## Rebuild steps

1. Verify every archive: `sha256sum -c SHA256SUMS`.
2. Extract `Tale-source-<version>.tar.gz` and change into that directory.
3. Install the toolchain pinned by `rust-toolchain.toml`, plus Bun.
4. Build the app and its speech runtime from source:

   ```sh
   bun install --frozen-lockfile
   bun run tauri build --features neural-tts --no-bundle --ci
   bun run tauri bundle --features neural-tts --bundles appimage
   ```

   On Windows, use `--bundles nsis` in the last command.

5. If the bundled `linuxdeploy` fails, package the produced `tale.AppDir` with an
   extracted `linuxdeploy` plus its GTK and AppImage plugins. Compare the final
   `usr/bin/tale` against the AppDir binary; packaging rewrites the executable.
6. Reinstall a voice in the app to confirm synthesis; the app reports its own
   diagnostics if the runtime cannot start.

The Swift-and-C++ build settings used for the sherpa-onnx artifacts are in
`cmake/espeak-ng-for-piper.cmake` and `cmake/piper-phonemize.cmake` inside the
sherpa-onnx archive. Tests, async, mbrola, libsonic, libpcaudio, klatt and the
speech player are disabled there; `EXTRA_cmn` and `EXTRA_ru` are enabled and the
espeak executable is not built.

## Still open

The eSpeak-ng data files shipped with each voice archive do not carry their own
complete licence and source declaration inside the archive. Keep the notices
above with any copy of the app and its voices.
