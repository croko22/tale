#!/usr/bin/env bash
# Downloads the exact source archives that the neural-tts runtime is built from
# and writes a checksum manifest. Run before publishing any narration build.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${1:-$root/corresponding-source}"
mkdir -p "$out"

fetch() {
  local name="$1" url="$2" sha="$3"
  if [[ -f "$out/$name" ]] && echo "$sha  $out/$name" | sha256sum -c --status -; then
    echo "have   $name"
    return
  fi
  echo "fetch  $name"
  curl --fail --location --silent --show-error --retry 3 --output "$out/$name.part" "$url"
  echo "$sha  $out/$name.part" | sha256sum -c --status -
  mv "$out/$name.part" "$out/$name"
}

# sherpa-onnx is fetched by URL rather than as a git checkout so the archive is
# byte-identical to the tag that produced the linked static libraries.
fetch "sherpa-onnx-1.13.8.tar.gz" \
  "https://github.com/k2-fsa/sherpa-onnx/archive/refs/tags/v1.13.8.tar.gz" \
  "b0374cc56dbc186d442ae73d5de743bb092470b640c4c50ce7b029044c0c4fa8"

fetch "espeak-ng-ed530aa113046142eb5115cf2fc9157854d0ffe1.zip" \
  "https://github.com/csukuangfj/espeak-ng/archive/ed530aa113046142eb5115cf2fc9157854d0ffe1.zip" \
  "e4e262cbe34f7fe21f91f1ba3397f2728e1f30eafbae7853f2b753a9ed13f0dd"

fetch "piper-phonemize-f3ff95afc03640bc1399e113e83361192a2fafb4.zip" \
  "https://github.com/csukuangfj/piper-phonemize/archive/f3ff95afc03640bc1399e113e83361192a2fafb4.zip" \
  "d9cca4e2bdc7d6dd8dffb96a4668283dbd3f77a9c194a3e530c1e8eba9406a5d"

# The linked library is prebuilt. Shipping its source as well is what makes the
# ONNX Runtime obligation answerable, so the libraries and the source travel together.
fetch "onnxruntime-linux-x64-static_lib-1.28.2-glibc2_17.zip" \
  "https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-linux-x64-static_lib-1.28.2-glibc2_17.zip" \
  "2dada92465b40a16fb5011956d93eaf90e3091cf621a953e5371a5e6a687794e"

# Linked by the Windows build: sherpa-onnx 1.13.8 pins it for the static CRT (/MT).
fetch "onnxruntime-win-x64-static_lib-MT-Release-1.28.2.tar.bz2" \
  "https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-win-x64-static_lib-MT-Release-1.28.2.tar.bz2" \
  "77c6cc2a419828f450a570851d7d6d2385523c411dbe858f841a4c7338a78881"

fetch "onnxruntime-1.28.2-source.tar.gz" \
  "https://github.com/microsoft/onnxruntime/archive/refs/tags/v1.28.2.tar.gz" \
  "a5003dfd85d66a4d45bd2757c7f813f9e835142e9a936ac04877c788d6afe938"

# The exact application source this release was built from. Override with
# TALE_SOURCE_REF when packaging a tag or a verified commit.
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/src-tauri/tauri.conf.json" | head -1)"
if [[ -z "$version" ]]; then
  echo "error: src-tauri/tauri.conf.json has no version" >&2
  exit 1
fi
( cd "$root" && git archive --format=tar.gz --prefix "tale-${version}/" \
  --output "$out/Tale-source-${version}.tar.gz" "${TALE_SOURCE_REF:-HEAD}" )

cp "$root/THIRD_PARTY_NOTICES.md" "$out/THIRD_PARTY_NOTICES.md"
cp "$root/docs/rebuild-native-runtime.md" "$out/REBUILDING.md"
cp "$root/LICENSE" "$out/LICENSE" 2>/dev/null || true
( cd "$out" && sha256sum ./*.tar.gz ./*.tar.bz2 ./*.zip LICENSE THIRD_PARTY_NOTICES.md REBUILDING.md > SHA256SUMS )
echo "corresponding source ready in $out"
