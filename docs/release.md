# Release runbook

`src-tauri/tauri.conf.json` owns the app version. The Release workflow derives
the tag from it (`v__VERSION__`) and names every installer from it, so never
tag by hand with a different version.

## Packaging constraints

Tauri filters `bundle.targets` against the host platform. Every platform in the
release matrix must produce at least one bundle, or `tauri-action` fails with
`No artifacts were found.`

| Target | Platform | Prerelease `0.1.0-alpha.3` |
| --- | --- | --- |
| `appimage` | Linux | yes |
| `deb` | Linux | yes |
| `rpm` | Linux | **no** — RPM version text rejects `-` |
| `dmg` | macOS | yes |
| `app` | macOS | yes |
| `nsis` | Windows | yes |
| `msi` | Windows | **no** — WiX needs a numeric prerelease such as `0.1.0-3` |

Keep exactly the targets that the matrix can build:

```json
"targets": ["appimage", "deb", "dmg", "app", "nsis"]
```

Adding `rpm` or `msi` to an alpha release fails the Linux or Windows job at
bundle time. To ship either format, switch the version to a numeric prerelease
first, and accept the matching version labels.

## Narrated alphas (Linux and Windows)

Tags matching `v0.1.0-alpha.*` are excluded from the cross-platform workflow.
Its version guard also refuses manual dispatch for these versions. Those builds
do not enable narration, so do not attach their installers to a narrated alpha.

1. Bump the app version, update the alpha guide/notices, and commit the release inputs.
2. Run feature-enabled Rust checks and real voice synthesis.
3. Build with `bun run tauri build --features neural-tts --no-bundle --ci`;
   require a successful exit, never an older cached binary.
4. Package with `bun run tauri bundle --features neural-tts --bundles appimage`.
   Inspect actual errors before using an extracted-tool fallback. Verify the
   final AppImage's executable against the newly packaged AppDir.
5. Build the Windows installer from the exact release commit on `main`: run
   `gh workflow run ci.yml --ref main`, confirm the run's commit and its Windows job,
   and download the `tale-windows-installer` artifact. That job enables `neural-tts`.
6. Use `scripts/alpha-source.sh <output-dir>` for pinned runtime inputs.
   Supplement those inputs with the exact Tale commit's source, ONNX Runtime's
   upstream source (the helper downloads its prebuilt library), complete notices,
   and the native rebuilding instructions. Do not label prebuilt libraries as source.
7. Push the exact tested source to `main`, confirm CI, and tag that commit.
   Steps 5 and 6 use that pushed commit.
8. Create a draft prerelease containing only the verified Linux AppImage and Windows installer,
   corresponding sources, notices, and checksums. Inspect assets before publishing.

Do not publish an old AppDir after a failed build. The local convenience wrapper
may suppress a bundler failure; its exit alone is not release verification.

## Managed cross-platform checklist

1. CI is green on `main`, including `cargo deny` (`just audit`).
2. Bump `version` in `src-tauri/tauri.conf.json`.
3. Commit the bump, tag `v<version>`, and push the tag.
4. Confirm all four Release jobs succeed and the draft contains `AppImage`,
   `DEB`, both `DMG`s, and the NSIS `setup.exe`.
5. Publish the draft as a prerelease: `gh release edit v<version> --draft=false --prerelease`.

## Test fixtures

Never hardcode a temporary directory. CI runners do not have `/tmp/opencode`;
use `tempfile::tempdir()` so fixtures run wherever the suite runs.
