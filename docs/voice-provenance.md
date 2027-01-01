# Downloadable voice provenance

Tale ships a pinned voice catalog. The first voice is **LJSpeech medium**,
catalog ID `en_US-ljspeech-medium`. The additional voices below use the same
archive, per-file manifest, and notice verification path. Its author explicitly permits model redistribution,
and its dataset has a separate public-domain statement. This does **not** make
the accompanying eSpeak-ng data or native runtime public domain, and it does
not establish complete Linux alpha GPL compliance.

## Exact asset

| Item | Pinned value |
| --- | --- |
| Archive | `vits-piper-en_US-ljspeech-medium.tar.bz2` |
| Origin | [k2-fsa/sherpa-onnx, tts-models](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-ljspeech-medium.tar.bz2) |
| GitHub asset ID | `276487068` |
| Compressed bytes | `67169893` |
| Regular files / expanded file bytes | `359` / `81529587` |
| Archive SHA-256 | `3dfb4b759d8be032a4903a9538d128b0fda2a06ab1de6cbc2d93a97e2dd83dba` |
| Sorted file-manifest SHA-256 | `80fd1ac45bf3cbd97b36aeeb3550548dd943e5dd90bef87f8d9ac3f6c95cb71c` |
| ONNX SHA-256 | `8ceba58a4b540d4e7e7e24ad079cf0d92762a4fd334e059f12940787c6c37b3d` |
| `tokens.txt` SHA-256 | `ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d` |
| `MODEL_CARD` SHA-256 | `fbee1529c89d36b3fe76d7e9f3f832dce17f44900a52d76a9bda735654766b4d` |
| ONNX JSON SHA-256 | `141d612cc0a95ed7efc1ca936b845c2364967f2e9217c5dbfcf69fc4d6c65860` |
| Tale `NOTICE.txt` SHA-256 | `767b16dd22e4c9aeba543b839e5e4fa88c1a8c78ab686fc3012e12f2da74b816` |

The archive and file hashes were independently computed from a bounded public
HTTPS download on 2026-11-10, not inferred from engine licensing. GitHub's asset
metadata reported the same archive digest. The release tag is mutable; the
catalog's exact size and SHA-256 are the content version. Changed upstream bytes
are rejected rather than silently accepted. The manifest is UTF-8, one regular
file per line: `<lowercase sha256><two spaces><relative path>\n`, sorted by
relative path, excluding the common archive-root directory. Every archive file,
including all phonemizer data and the model card, is covered.

## Additional catalog voices

Every entry pins its compressed size, archive SHA-256, sorted file-manifest
SHA-256, archive root, license text, and a per-voice NOTICE. The model filename
is the catalog id plus `.onnx`, and the manifest pins its exact bytes.
Hashes were computed from bounded public HTTPS downloads on 2026-11-16. The
release tag is mutable; these pins are the content version.

| Catalog ID | Language | Archive bytes | Archive SHA-256 | Manifest SHA-256 |
| --- | --- | --- | --- | --- |
| `en_GB-cori-high` | en-GB | `115574061` | `42922f07738fcde2e49eed4e959635692f73b933de35a6b7c1010162ff566292` | `78715221bebebc84cb088e11349968144feee5aac7c9a468202929ae9e875463` |
| `es_ES-carlfm-x_low` | es-ES | `26520563` | `15585c5add2ab1915ce69e8c966c7c9fb0b6afb21f9b92f18110fda5a4787f99` | `a90e63cf903c7edbeaaddbcb3742dd12e46b013d0b737bfe71f5edb8271886b2` |
| `es_MX-claude-high` | es-MX | `67207890` | `ec33fb689c248fe64810aab564cba97babf0f506672cfd404928d46e751a4721` | `0577c010ae4eea67010fd17d7827a6a659c957a8bb5eb264106dc15c2fb54f62` |

### en_GB-cori-high

UK English female, trained from scratch on LibriVox public-domain recordings.
The archive MODEL_CARD records `Dataset License: public domain`. Model author:
Bryce Beattie, https://brycebeattie.com/files/tts/

### es_ES-carlfm-x_low

Spanish (Spain) single speaker, trained from scratch on the author's
public-domain dataset. Model: https://github.com/carlfm01/my-speech-datasets
The `x_low` tier is 16 kHz; the catalog exposes its size and quality honestly.

### es_MX-claude-high

Spanish (Mexico) single speaker. The archive MODEL_CARD records
`Dataset License: apache-2.0` and points to
https://huggingface.co/spaces/HirCoir/Piper-TTS-Spanish for training details.

Voices with unclear or restrictive terms are deliberately excluded, including
`en_US-ryan-*` (CC BY-NC-SA 4.0), `es_AR-daniela-*` (ShareAlike), and models
whose shipped model card contradicts their dataset card.


## Kokoro bundle

Kokoro is the second speech engine. One archive installs one model with eleven
English speakers. It uses the same download, checksum, manifest, and notice
path as the Piper voices, with larger bounds (512 MiB expanded, 4096 entries,
20 minutes). The pin lives in `src-tauri/src/voices/kokoro.rs`.

| Item | Pinned value |
| --- | --- |
| Archive | `kokoro-en-v0_19.tar.bz2` |
| Origin | [k2-fsa/sherpa-onnx, tts-models](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2) |
| Compressed bytes | `319625534` |
| Regular files / expanded file bytes | `360` / `369315617` |
| Archive SHA-256 | `912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7` |
| Sorted file-manifest SHA-256 | `fd6ca8229f94cdaf97822b4c3ae4829e99e50e2caa25e65e98c9eb72b595e026` |
| `model.onnx` SHA-256 | `10ff414106a038ce7e9e0126c6461e4dc8a86efaa89dc91d2009d69fe635e339` |
| `voices.bin` SHA-256 | `a372c67b056ef0b695c375d39b99630d23fb07ad4c8d87aa32a19a62fca523ad` |
| `LICENSE` SHA-256 | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

Hashes were computed on 2026-12-24 from an anonymous HTTPS download and match
both the release's `checksum.txt` and GitHub's asset digest. The archive holds
only regular files and directories.

- **Licence:** the archive's `LICENSE` is Apache-2.0, and the
  [upstream repository](https://huggingface.co/hexgrad/kLegacy) for v0.19 is
  published as Apache-2.0. Upstream gives no separate statement for the speaker
  table or for v0.19 training data. The bundled `espeak-ng-data` is
  GPL-3.0-or-later.
- **Speakers:** ids 0 to 10 come from `speaker2id` in the model's own ONNX
  metadata and match the
  [sherpa-onnx documentation](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html).
- **Why the full model:** on the reference machine (i5-13500HX, 4 threads) it
  synthesizes about 3.4 times faster than real time. The smaller int8 build
  reached only about 1.5 times. The multi-language bundles need lexicon files
  this provider does not pass.

## Model permission, independently of the engine

The [model author's download page](https://brycebeattie.com/files/tts/) identifies
LJSpeech medium as a US English female single-speaker voice, trained from
scratch for 1000 epochs using LJ Speech, and explicitly states:

> License: public domain

The same page states:

> Feel free to use these for any legal and ethical purpose. If somebody wants
> to upload these to HuggingFace or somewhere similar, you have my blessing.

The archive's preserved `MODEL_CARD` identifies the dataset as public domain,
links to that author's page, and describes the same training. The model card's
recording-rate prose says 22500 Hz; its header says 22,050 Hz. Tale does not
infer an output rate from either statement: it validates the runtime's returned
sample rate. The [upstream model card](https://huggingface.co/rhasspy/piper-voices/blob/main/en/en_US/ljspeech/medium/MODEL_CARD)
provides an additional provenance reference, not a substitute model license.

## Dataset permission

The [LJ Speech Dataset 1.1 owner page](https://keithito.com/LJ-Speech-Dataset/)
independently states:

> This dataset is in the public domain in the US (and most likely other
> countries as well). There are no restrictions on its use.

It also states that all text, audio, and annotations are public domain and may
be used without attribution. Recordings are by Linda Johnson from LibriVox;
alignment and annotation are by Keith Ito. Keep these credits even though the
page does not require attribution. The site's qualification about countries is
preserved here; this is not a worldwide legal determination.

## Native runtime and data: remaining distribution gate

The archive contains `espeak-ng-data` but no complete GPL license or identified
corresponding-source snapshot for that data. The data must **not** be described
as public domain merely because the voice is public domain. The
[eSpeak NG COPYING file](https://github.com/espeak-ng/espeak-ng/blob/master/COPYING)
is GPL-3.0; the project's distribution terms and individual source/data notices
must be carried through. The `sherpa-onnx` Rust dependency is pinned to
`1.13.8`; its native artifacts also include eSpeak-ng and ONNX Runtime.
That pin is also a functional requirement: sherpa-onnx 2.0.0 removed the
eSpeak-ng/piper_phonemize frontend, so 2.x cannot tokenize Piper VITS text at
all (`Failed to convert '…' to token IDs`) and `vits.data_dir` is ignored.
Do not upgrade until a phonemizer feeds `GenerationConfig.phoneme_codepoints`.
An engine's Apache/MIT license does not clear its linked components or models.

Before calling the alpha redistributable, the packaging owner must establish
the exact native artifacts and eSpeak-ng data/source provenance, preserve
their original notices, include complete license texts, and supply the complete
corresponding-source route for the GPL-compatible combined distribution. This
includes the native build configuration and any required source modifications,
not only a link to an upstream repository. These obligations are still open.
No existing Tale package license is changed by the voice installer.

## Installer and provider contract

`voices::VoiceInstaller::new(root)` accepts the application-owned **models
root**, never a developer-local fallback. `catalog()` is offline and reports
installed only after validating all pinned files. `install(id, progress)` is
blocking and accepts only the catalog ID. The parent must invoke it on a
blocking worker and forward `InstallProgress` to the UI. Its phases are
`downloading`, `verifying`, `installing`, `ready`, and `cancelled`; byte counters
always refer to the compressed download. Failures return `AppError`; the parent
must show the actual cause and Retry/Install voice actions rather than claiming
speech succeeded.

Downloads use only HTTPS on port 443 at `github.com` and
`release-assets.githubusercontent.com`, no proxies, at most three redirects,
filtered public IPv4 DNS answers, a 15-second connect/DNS bound, a 10-second
read-idle timeout, and a 300-second operation deadline. IPv6 is deliberately
not used. Cancel is checked between reads and extraction/hash blocks; a stalled
network operation can take up to its bounded timeout to observe cancellation.
No application-created detached worker thread is used.

The complete archive checksum is verified before extraction. Links, absolute
or traversing paths, duplicate entries, special files, reserved metadata names,
over 1024 entries, and over 128 MiB of decompressed TAR data are rejected. The
entire decompressed stream is counted, including bytes after the TAR end marker.
Raw TAR iteration rejects hidden GNU/PAX metadata records instead of letting
the TAR library consume them outside the entry budget. The inspected pinned
archive contains only 359 regular-file records and 38 directory records.
The extractor never applies archive ownership, permissions, or executable bits.

Each job uses its own temporary directories under `root/<voice_id>`.
After verification, a same-filesystem atomic replacement of `current` selects
an immutable `voice-*` generation. Cancellation/failure drops only that job's
temporary files and does not replace a previously working generation. A mutex
and filesystem lock prevent overlapping jobs. Earlier successful generations
are intentionally retained; future garbage collection is outside this change.
The models root must be private to the application user; the checks do not
defend against a malicious same-user process racing file changes after hashing.

`voices::verify_installed(&root, id) -> Result<PathBuf, AppError>` resolves that
marker, checks the pinned manifest and notices, then hashes **every** installed
archive file and rejects added files/links before returning the generation
directory. Piper uses only the exact named ONNX file there. It never trusts
arbitrary `.onnx` presence or passes fixture/corrupt model bytes to native code.
Failed lazy initialization is not cached, so repaired installs can retry on the
same engine instance. A successful runtime may be cached. Both engines
synthesize at their natural speed, and `tts::time_scale` then sets the exact
0.75x to 2.5x duration without changing pitch, because the models only
approximate a requested speed. From 1.5x up, Kokoro instead renders at 1.5x,
which it keeps on average, and `time_scale` does the rest: this saves a third of
the work, and a single sentence can be several percent faster or slower than
selected. NUL text and empty/nonfinite
PCM or implausible sample rates are rejected.

The committed tests create tiny archives and private temporary roots under
`/tmp/opencode`; fixture model bytes are never presented as real ONNX or fed
to sherpa. The required focused commands are:

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib voices
cargo test --manifest-path src-tauri/Cargo.toml --features neural-tts --lib tts::piper
```

These deterministic tests are not proof of audible playback, UI integration,
production-network delivery, or complete GPL compliance. Those remain parent
integration and packaging checks. Never use the real user's app data for them.
