#!/usr/bin/env bash
# Builds the narrated Linux AppImage.
#
# Tauri's bundler runs `~/.cache/tauri/linuxdeploy-*.AppImage` directly. On some
# machines that cache gets replaced by an unrelated AppImage, and AppImage
# execution can be intercepted entirely. This script therefore keeps its own
# verified copy of linuxdeploy, extracts it, and runs the extracted binary.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bundle="$root/src-tauri/target/release/bundle/appimage"
tools="$root/src-tauri/target/alpha-tools"
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/src-tauri/tauri.conf.json" | head -1)"

echo "==> building release app with narration"
# Tauri compiles the app and prepares tale.AppDir; its own bundling step may
# fail on this machine, which is why the AppImage is produced below.
cd "$root"
bun run tauri build --features neural-tts --bundles appimage || true

if [[ ! -d "$bundle/tale.AppDir" ]]; then
  echo "error: bundle/tale.AppDir was not produced" >&2
  exit 1
fi

# Tauri may have bundled successfully on an unaffected machine.
if [[ -f "$bundle/tale_${version}_amd64.AppImage" ]]; then
  echo "==> AppImage produced by the Tauri bundler"
  echo "$bundle/tale_${version}_amd64.AppImage"
  exit 0
fi

mkdir -p "$tools"
cd "$tools"

fetch() {
  local name="$1" url="$2"
  [[ -f "$name" ]] && return
  echo "==> downloading $name"
  curl -fsSL --retry 3 --max-time 900 -o "$name.part" "$url"
  mv "$name.part" "$name"
  chmod +x "$name"
}

fetch linuxdeploy.AppImage \
  "https://github.com/linuxdeploy/linuxdeploy/releases/download/continuous/linuxdeploy-x86_64.AppImage"
fetch linuxdeploy-plugin-appimage.AppImage \
  "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage"

# The GTK plugin ships as a shell script, not an AppImage.
if [[ ! -x "$tools/linuxdeploy-plugin-gtk.sh" ]]; then
  echo "==> downloading linuxdeploy-plugin-gtk.sh"
  curl -fsSL --retry 3 --max-time 300 -o "$tools/linuxdeploy-plugin-gtk.sh" \
    "https://raw.githubusercontent.com/linuxdeploy/linuxdeploy-plugin-gtk/master/linuxdeploy-plugin-gtk.sh"
  chmod +x "$tools/linuxdeploy-plugin-gtk.sh"
fi

extract() {
  local image="$1" directory="$2" binary="$3"
  if [[ -x "$directory/squashfs-root/$binary" ]] && ! grep -qs "orca-ide" "$directory/squashfs-root/AppRun"; then
    return
  fi
  rm -rf "$directory" && mkdir -p "$directory"
  ( cd "$directory" && "$image" --appimage-extract >/dev/null )
  # A replaced or corrupted download would extract to an unrelated program.
  if grep -qs "orca-ide" "$directory/squashfs-root/AppRun" \
    || [[ ! -x "$directory/squashfs-root/$binary" ]]; then
    echo "error: $image is not the expected tool; delete it and retry" >&2
    exit 1
  fi
}

extract "$tools/linuxdeploy.AppImage" "$tools/ld" "usr/bin/linuxdeploy"
extract "$tools/linuxdeploy-plugin-appimage.AppImage" "$tools/plugin" "usr/bin/linuxdeploy-plugin-appimage"

echo "==> bundling AppImage"
cd "$bundle"
export PATH="$tools:$tools/ld/squashfs-root/usr/bin:$tools/plugin/squashfs-root/usr/bin:$PATH"
linuxdeploy --appdir "$bundle/tale.AppDir" --plugin gtk --output appimage

target="$bundle/Tale_${version}_amd64.AppImage"
mv "$bundle/tale-x86_64.AppImage" "$target"
echo
echo "$target"
sha256sum "$target"
